# @bdd-source: src/slot/bias.ts
# @bdd-anchor: BIAS_HESITANT
# @bdd-anchor: BIAS_GUARDED
# @bdd-anchor: BiasReader
# @bdd-anchor: readBias
# @bdd-anchor: biasTendency
# @bdd-hash: 7feee7430d47

Feature: slot/bias
  作为本仓维护者
  我需要 src/slot/bias.ts 的对外行为被规格化描述
  以便版本切片发布时复核该文件的外部契约是否被无意破坏

  Scenario: 【现状】slot/bias 的导出面与锚点一致
    Given 源码文件 "src/slot/bias.ts" 存在于当前工作树
    And 其导出面包含 `BIAS_HESITANT`、`BIAS_GUARDED`、`BiasReader`、`readBias`、`biasTendency`
    When 运行本仓门禁测试（含 bdd-anchors 核对）
    Then 镜像 bdd/slot/bias.feature 的锚点与源码导出一一对应

  Scenario: 【现状】slot/bias 的外部契约未被无意破坏
    Given 镜像指纹对应源码内容（STAR_VERSION 字面量归一化后计算）
    When 该文件所属版本切片发布
    Then 镜像随同一 commit 进入发布物，且 bdd-anchors 门禁保持全绿
