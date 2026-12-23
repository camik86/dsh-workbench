/**
 * Host 半边：本插件只做浏览器 UI，Host 不注册任何东西。
 * 保留一个空的 apply 是为了让「Host 插件」和「Client 插件」的加载链路都成立
 * （package.json 的 exports["."] 指向这里）。
 */
export function apply() {}
