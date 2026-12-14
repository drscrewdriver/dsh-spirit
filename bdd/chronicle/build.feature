# @bdd-source: src/chronicle/build.ts
# @bdd-anchor: CHRONICLE_PER_DAY_DEFAULT
# @bdd-anchor: CHRONICLE_DAYS_MAX
# @bdd-anchor: CHRONICLE_TEXT_MAX
# @bdd-anchor: CHRONICLE_LEARNED_PER_DAY
# @bdd-anchor: ChronicleFeelInput
# @bdd-anchor: ChronicleWorkInput
# @bdd-hash: 1afc3cba8345

Feature: chronicle/build
  作为本仓维护者
  我需要 src/chronicle/build.ts 的对外行为被规格化描述
  以便版本切片发布时复核该文件的外部契约是否被无意破坏

  Scenario: 【现状】chronicle/build 的导出面与锚点一致
    Given 源码文件 "src/chronicle/build.ts" 存在于当前工作树
    And 其导出面包含 `CHRONICLE_PER_DAY_DEFAULT`、`CHRONICLE_DAYS_MAX`、`CHRONICLE_TEXT_MAX`、`CHRONICLE_LEARNED_PER_DAY`、`ChronicleFeelInput`、`ChronicleWorkInput`
    When 运行本仓门禁测试（含 bdd-anchors 核对）
    Then 镜像 bdd/chronicle/build.feature 的锚点与源码导出一一对应

  Scenario: 【现状】chronicle/build 的外部契约未被无意破坏
    Given 镜像指纹对应源码内容（STAR_VERSION 字面量归一化后计算）
    When 该文件所属版本切片发布
    Then 镜像随同一 commit 进入发布物，且 bdd-anchors 门禁保持全绿
