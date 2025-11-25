import { rpc_client } from "./fastrpc.js";
import fs from 'fs';
import path from 'path';


const client = new rpc_client('http://127.0.0.1:8000');
await new Promise(r => setTimeout(r, 500));
// 自动加载 /funcs，兼容 Python 的 bytes/str/int 等类型
console.log(client.functions);
{
    echo_int: { params: { text: 'int' }, return: 'int', doc: null },
    echo_float: { params: { text: 'float' }, return: 'float', doc: null },
    echo_bool: { params: { text: 'bool' }, return: 'bool', doc: null },
    echo_list: { params: { text: 'list' }, return: 'list', doc: null },
    echo_dict: { params: { text: 'dict' }, return: 'dict', doc: null },
    echo_bytes: { params: { text: 'bytes' }, return: 'bytes', doc: null },
    echo_str: { params: { text: 'str' }, return: 'str', doc: null },
    echo_datetime: { params: { text: 'datetime' }, return: 'datetime', doc: null }
}
client.echo_int({ text: 1 }).then(console.log);
client.echo_float({ text: 1.1 }).then(console.log);
client.echo_bool({ text: true }).then(console.log);
client.echo_list({ text: [1, 2, 3] }).then(console.log);
client.echo_dict({ text: { a: 1, b: 2 } }).then(console.log);
client.echo_str({ text: 'hello' }).then(console.log);
client.echo_datetime({ text: new Date() }).then(console.log);

client.echo_bytes({ text: 'C:/project/a.data' })
    .then((result) => {
        if (Buffer.isBuffer(result)) {
            // 指定保存路径（可自定义）
            const outputPath = path.join('C:/project/fastrpc-js', 'downloaded_file.data');

            // 同步写入（简单）
            fs.writeFileSync(outputPath, result);
            console.log('✅ 文件已保存到:', outputPath);

            // 或异步写入
            // fs.writeFile(outputPath, result, (err) => {
            //   if (err) throw err;
            //   console.log('✅ 文件已保存到:', outputPath);
            // });
        } else {
            console.error('返回的不是 Buffer:', result);
        }
    })
    .catch(console.error);