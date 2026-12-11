// Vite 构建期环境变量的最小类型声明：仅暴露本仓实际使用的字段，避免引入完整客户端类型面。
interface ImportMetaEnv {
  readonly DEV: boolean
}

interface ImportMeta {
  readonly env: ImportMetaEnv
}
