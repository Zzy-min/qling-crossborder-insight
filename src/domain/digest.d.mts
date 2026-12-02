/**
 * 跨运行时摘要工具的类型声明。
 *
 * 实现只有一份：`digest.mjs`。浏览器、Node 服务端、Worker 都 import 它，
 * 保证同一份数据在任何端算出的指纹完全一致——审计链跨端对不上的
 * 最常见原因就是各端用了不同实现。
 */

/** 稳定序列化：对象键按字典序输出，非有限数字直接抛错。 */
export declare function canonicalJson(value: unknown): string

/** SHA-256 十六进制小写。 */
export declare function sha256Hex(input: string | Uint8Array): string
