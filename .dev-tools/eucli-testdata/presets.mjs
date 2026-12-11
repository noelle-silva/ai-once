import { registerPreset } from './engine/registry.mjs'

// 自由叠层封装：预设只声明「主题组合 + 主题缺省值」，
// 不携带任何生成逻辑，具体产物完全由被引用的主题原子负责。
// fresh-empty 已在 engine/registry.mjs 预注册，这里只登记新增两套。

registerPreset({
  name: 'showcase',
  description: '多空间、占位供应商、多套模板、问答历史与图片附件的演示态',
  topics: ['workspace-showcase'],
})

registerPreset({
  name: 'stress-history',
  description: '演示态之上叠加按规模线性放缩的大规模问答历史压力态',
  topics: ['workspace-showcase', 'bulk-history'],
})
