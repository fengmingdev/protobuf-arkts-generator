# 变更日志

## 0.1.0
- 初始公开版本：ArkTS Protobuf 生成器，支持 JSON/WKT、服务客户端、运行时依赖最小化
- ArkTS 兼容修复：保留字避让、无扩展名导入、UTF-8/Base64 纯算法实现
- 新增快速检查脚本：`npm run arkts:check`

## 0.1.1
- README 徽章与示例完善（编码/解码/JSON/map/oneof）
- 生成器稳健性修复（decode 标签变量统一为 `fieldTag`，fromJson 全量 `safeIdent`）
- 索引合并与导入路径规范（无 `.ets` 后缀）
- 发布与开源文档（CONTRIBUTING/CODE_OF_CONDUCT/SECURITY/CHANGELOG）
