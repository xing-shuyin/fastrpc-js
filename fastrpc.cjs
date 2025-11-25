// fastrpc.cjs
const express = require('express');
const multer = require('multer');
const axios = require('axios');
const fs = require('fs');
const { URLSearchParams } = require('url');
const FormData = require('form-data');
const { v4: uuidv4 } = require('uuid');
const os = require('os');
const path = require('path');

// 类型映射：JS 内部类型 ↔ Python FastRpc 类型名
const JS_TO_PY_TYPE = {
    buffer: 'bytes',
    string: 'str',
    number: 'number', // Python 不区分 int/float，但 JS 统一为 number
    boolean: 'bool',
    object: 'dict',
    array: 'list',
    date: 'datetime',
    file: 'bytes' // file 是传输语义，实际类型是 bytes
};

const PY_TO_JS_PARAM_TYPE = {
    bytes: 'file',      // 上传字段
    str: 'string',
    int: 'number',
    float: 'number',
    bool: 'boolean',
    dict: 'object',
    list: 'array',
    datetime: 'date'
};

// ======================
//        服务端（兼容 Python 类型名）
// ======================
class rpc {
    constructor() {
        this.app = express();
        this.registry = {};
        this.upload = multer({ storage: multer.memoryStorage() });
        this.LOCAL_HOSTS = ['127.0.0.1', 'localhost', '::1', '0.0.0.0'];

        // 中间件
        this.app.use(express.urlencoded({ extended: true, limit: '50mb' }));
        this.app.use(express.json({ limit: '50mb' }));

        // 元数据端点：返回 Python 风格类型名
        this.app.get('/funcs', (req, res) => {
            const metadata = {};
            for (const [path, meta] of Object.entries(this.registry)) {
                const pyParams = {};
                for (const [name, jsType] of Object.entries(meta.params)) {
                    pyParams[name] = JS_TO_PY_TYPE[jsType] || jsType;
                }
                metadata[path] = {
                    params: pyParams,
                    return: JS_TO_PY_TYPE[meta.returns] || meta.returns, // 注意：Python 用 'return'，不是 'returns'
                    doc: meta.doc
                };
            }
            res.json(metadata);
        });

        // RPC 执行端点
        this.app.post('/run/:path', this.upload.any(), async (req, res) => {
            const { path } = req.params;
            const funcMeta = this.registry[path];
            if (!funcMeta) {
                return res.status(404).json({ error: `Function not found: ${path}` });
            }

            const { func, params: paramSpecs, returns } = funcMeta;
            const isLocal = this.LOCAL_HOSTS.includes(req.hostname);

            try {
                const args = {};
                for (const [name, type] of Object.entries(paramSpecs)) {
                    if (type === 'file' || type === 'buffer') {
                        const file = req.files?.find(f => f.fieldname === name);
                        if (!file) {
                            return res.status(400).json({ error: `Missing file: ${name}` });
                        }
                        args[name] = file.buffer;
                        continue;
                    }

                    const value = req.body[name];
                    if (value === undefined) {
                        return res.status(400).json({ error: `Missing parameter: ${name}` });
                    }

                    if (isLocal && (type === 'buffer' || type === 'file') && typeof value === 'string' && fs.existsSync(value)) {
                        args[name] = fs.readFileSync(value);
                        continue;
                    }

                    args[name] = this.convertValue(type, value);
                }

                const result = await func(args);

                // 返回处理
                if (Buffer.isBuffer(result) || returns === 'buffer' || returns === 'file') {
                    if (isLocal) {
                        const tmpPath = path.join(os.tmpdir(), `${uuidv4()}.bin`);
                        fs.writeFileSync(tmpPath, result);
                        return res.type('text/plain').send(tmpPath);
                    } else {
                        return res
                            .type('application/octet-stream')
                            .set('Content-Disposition', `attachment; filename=${path}.bin`)
                            .send(result);
                    }
                }

                switch (returns) {
                    case 'number':
                    case 'boolean':
                        return res.send(String(result));
                    case 'object':
                    case 'array':
                        return res.json(result);
                    case 'date':
                        return res.json(result.toISOString());
                    default:
                        return res.send(String(result));
                }
            } catch (error) {
                console.error(`[RPC ERROR ${path}]:`, error);
                res.status(500).json({ error: error.message || 'Internal error' });
            }
        });
    }

    convertValue(type, value) {
        switch (type) {
            case 'string': return String(value);
            case 'number': return Number(value);
            case 'boolean': return ['1', 'true', 'yes'].includes(String(value).toLowerCase());
            case 'object':
            case 'array': return JSON.parse(value);
            case 'date': return new Date(value);
            case 'buffer':
            case 'file': return Buffer.from(value);
            default: return value;
        }
    }

    // 注意：用户仍用 JS 类型名注册
    method(path, options = {}) {
        return (handler) => {
            const { params = {}, returns = 'any', doc = '' } = options;
            this.registry[path] = { func: handler, params, returns, doc };
        };
    }

    listen(port, host = '0.0.0.0') {
        this.app.listen(port, host, () => {
            console.log(`✅ RPC server running on http://${host}:${port}`);
        });
    }
}

// ======================
//        客户端（兼容 Python 服务端）
// ======================
class rpc_client {
    constructor(baseUrl) {
        this.baseUrl = baseUrl.replace(/\/$/, '');
        this.isLocal = ['127.0.0.1', 'localhost', '::1'].some(host =>
            this.baseUrl.includes(host) || this.baseUrl.includes(`://${host}:`)
        );
        this.session = axios.create({ baseURL: this.baseUrl });
        this.functions = {};
        this.loadFunctions();
    }

    async loadFunctions() {
        try {
            const { data } = await this.session.get('/funcs');
            this.functions = data;
            for (const name of Object.keys(this.functions)) {
                this[name] = this.createProxy(name);
            }
        } catch (error) {
            console.error('Failed to load RPC functions:', error.message);
            throw error;
        }
    }

    createProxy(funcName) {
        return async (...args) => {
            const meta = this.functions[funcName];
            if (!meta) throw new Error(`Function not found: ${funcName}`);

            const pyReturnType = meta.return;
            const pyParams = meta.params;

            // 映射类型
            const jsParamTypes = {};
            let hasFile = false;
            for (const [name, pyType] of Object.entries(pyParams)) {
                const jsType = PY_TO_JS_PARAM_TYPE[pyType] || pyType;
                jsParamTypes[name] = jsType;
                if (jsType === 'file') hasFile = true;
            }

            // === 参数解析：支持纯命名 or 位置+命名 ===
            let namedArgs = null;
            let positionalArgs = args;

            if (
                args.length === 1 &&
                typeof args[0] === 'object' &&
                !Array.isArray(args[0]) &&
                !Buffer.isBuffer(args[0])
            ) {
                namedArgs = args[0];
                positionalArgs = [];
            } else if (
                args.length > 0 &&
                typeof args[args.length - 1] === 'object' &&
                !Array.isArray(args[args.length - 1]) &&
                !Buffer.isBuffer(args[args.length - 1])
            ) {
                namedArgs = args[args.length - 1];
                positionalArgs = args.slice(0, -1);
            } else {
                namedArgs = {};
            }

            const finalArgs = {};
            const paramNames = Object.keys(pyParams);

            // 位置参数
            for (let i = 0; i < positionalArgs.length && i < paramNames.length; i++) {
                finalArgs[paramNames[i]] = positionalArgs[i];
            }

            // 命名参数覆盖
            for (const [name, value] of Object.entries(namedArgs)) {
                if (pyParams.hasOwnProperty(name)) {
                    finalArgs[name] = value;
                }
            }

            // === 构建请求 ===
            let requestData, headers;

            if (hasFile) {
                const formData = new FormData();

                for (const [name, value] of Object.entries(finalArgs)) {
                    const jsType = jsParamTypes[name];
                    if (jsType === 'file') {
                        if (typeof value === 'string' && fs.existsSync(value)) {
                            const stream = fs.createReadStream(value);
                            formData.append(name, stream, { filename: path.basename(value) });
                        } else if (Buffer.isBuffer(value)) {
                            formData.append(name, value, { filename: 'buffer.bin' });
                        } else {
                            throw new Error(`Invalid file input for ${name}: expected file path or Buffer`);
                        }
                    } else {
                        formData.append(name, this.serializeValue(jsType, value));
                    }
                }

                requestData = formData;
                headers = formData.getHeaders();
            } else {
                const params = new URLSearchParams();
                for (const [name, value] of Object.entries(finalArgs)) {
                    const jsType = jsParamTypes[name];
                    params.append(name, this.serializeValue(jsType, value));
                }
                requestData = params;
                headers = { 'Content-Type': 'application/x-www-form-urlencoded' };
            }

            try {
                const responseType = this.getResponseType(pyReturnType);
                const response = await this.session.post(`/run/${funcName}`, requestData, {
                    headers,
                    responseType
                });
                return this.processResponse(response, pyReturnType);
            } catch (error) {
                const msg = error.response?.data?.error || error.message;
                throw new Error(`RPC call failed: ${msg}`);
            }
        };
    }

    serializeValue(jsType, value) {
        switch (jsType) {
            case 'boolean': return value ? '1' : '0';
            case 'object':
            case 'array': return JSON.stringify(value);
            case 'date': return value instanceof Date ? value.toISOString() : String(value);
            default: return String(value);
        }
    }

    getResponseType(pyReturnType) {
        if (this.isLocal && ['bytes', 'buffer', 'file'].includes(pyReturnType)) {
            return 'text'; // 本地模式：期待路径字符串
        }
        return ['bytes', 'buffer', 'file'].includes(pyReturnType) ? 'arraybuffer' : 'json';
    }

    processResponse(response, pyReturnType) {
        if (['bytes', 'buffer', 'file'].includes(pyReturnType)) {
            if (this.isLocal && typeof response.data === 'string') {
                const content = fs.readFileSync(response.data);
                fs.unlinkSync(response.data);
                return content;
            }
            return Buffer.from(response.data);
        }

        const data = response.data;
        switch (pyReturnType) {
            case 'int':
            case 'float':
            case 'number': return Number(data);
            case 'bool': return String(data) === '1' || String(data).toLowerCase() === 'true';
            case 'datetime': return new Date(data);
            case 'dict':
            case 'list':
            case 'object':
            case 'array': return data;
            case 'str':
            default: return String(data);
        }
    }
}

// 导出 CommonJS 模块
module.exports = {
    rpc,
    rpc_client
};