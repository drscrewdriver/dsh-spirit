# @bdd-source: src/persona/presets.ts
# @bdd-anchor: PERSONA_PRESETS_FILE
# @bdd-anchor: PERSONA_AUDIT_FILE
# @bdd-anchor: PRESET_FILE_VERSION
# @bdd-anchor: SESSION_BINDING_GC_MS
# @bdd-anchor: PersonaPreset
# @bdd-anchor: PersonaPresetFile
# @bdd-hash: a234ff4643bf

Feature: persona/presets
  作为本仓维护者
  我需要 src/persona/presets.ts 的对外行为被规格化描述
  以便版本切片发布时复核该文件的外部契约是否被无意破坏

  Scenario: 【现状】persona/presets 的导出面与锚点一致
    Given 源码文件 "src/persona/presets.ts" 存在于当前工作树
    And 其导出面包含 `PERSONA_PRESETS_FILE`、`PERSONA_AUDIT_FILE`、`PRESET_FILE_VERSION`、`SESSION_BINDING_GC_MS`、`PersonaPreset`、`PersonaPresetFile`
    When 运行本仓门禁测试（含 bdd-anchors 核对）
    Then 镜像 bdd/persona/presets.feature 的锚点与源码导出一一对应

  Scenario: 【现状】persona/presets 的外部契约未被无意破坏
    Given 镜像指纹对应源码内容（STAR_VERSION 字面量归一化后计算）
    When 该文件所属版本切片发布
    Then 镜像随同一 commit 进入发布物，且 bdd-anchors 门禁保持全绿
