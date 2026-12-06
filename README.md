# orflow

在 Orca 里用画布编排一支 agent 团队，由一个指挥官 agent（默认 claude，可以换）按图派活，插件负责强制执行图上的规则。

## 概念

| 画布元素 | 含义 |
| --- | --- |
| ★ 指挥官 | 每张图一个。读作战计划，用 `orca orchestration` 派活、读回报、做判断。代理从 Orca 新标签页中可选的代理里选（默认 claude），选完代理再选模型和推理强度。 |
| ◉ Agent | 名称、代理（从 Orca 新标签页中可选的代理里选，可以稍后再指定）、模型和推理强度（选完代理后从它的模型列表里选，留默认就用代理自己的配置）、手写的功能介绍、角色说明、输出要求、工作区（当前 / 独立子 worktree）。 |
| → 单向箭头 | 派活：A 的产出交给 B，A 可以给 B 布置任务，B 不能主动找 A。 |
| ⇄ 双向箭头 | 两个 Agent 干活时可以互相 `send` / `ask`。 |
| ◆ 判断 | 写一个问题，出边标分支（是 / 否…），指挥官用 `orflow decide` 下结论。 |
| ↻ 循环 | 在箭头上勾选「循环」并设置上限，超过上限插件就拒绝再派。 |
| ⛩ 关卡 | 条件：节点完成 / 人工确认 / 命令通过（exit 0）/ 指挥官提交证据；规则可选全部满足或任一满足。「人工审批」「汇合」是两个预设。 |
| ⑂ 并行分发 | 上游完成后，出边的节点同时派出。 |

## 怎么用

1. 在 Orca 的 + 菜单里新建「orflow 流程图」，或者选「开发小队示例」。
2. 在画布上画：双击空白处添加 Agent，从节点右侧的圆点拖出箭头，右侧面板编辑属性。
3. 在工具栏输入本次目标，点「▶ 运行」。也可以在右侧边栏「orflow 运行」里选择文件和工作区来启动。
4. 侧边栏会实时显示每个节点的状态，你可以勾选人工条件、驳回、直接指定判断结论、停止运行。

## 规则怎么执行

- 插件把图编译成 `~/.orflow/runs/<runId>/plan.md`，再启动指挥官：没选模型时用 host API `agent.launch`；选了模型时用 `orca agent launch --model … --effort …`，和新标签页的启动方式一样（host API 不收模型参数）。
- 画布里的代理和模型列表来自 `orca agent installed` / `orca agent models`，由插件 worker 调用并缓存。读不到时退回内置的代理列表，模型改为手填。
- 指挥官派活时，spec 第一行必须写 `[orflow run=<id> node=<节点id>]`。
- `agent.tool.before`：拦截 Claude 执行的 `orca orchestration worker-start/send`，检查箭头权限、上游是否完成、关卡条件、循环上限和指定的代理、模型、推理强度，不满足就拒绝，并告诉 agent 原因。
- `agent.prompt.before`：派活 prompt 送达 worker 前再检查一次。这一道对所有代理都生效，包括不是 Claude 的指挥官。
- `agent.tool.after`：记下 dispatch id，并识别 worker 的 `worker_done` 回报，自动把节点标为完成。
- 辅助 CLI `node ~/.orflow/orflow.mjs`（插件启动时生成）通过本地 socket 和插件通信：`status / done / decide / check / evidence / finish`。

限制：`agent.tool.before` 只能拦截 Claude Code。其他代理（codex 等）的工具调用只会上报，越权行为要到派活 prompt 那一步才会被拦下。SSH / WSL 上的 agent 目前不经过 hook。

## 开发

```sh
orca plugin test . --json
orca plugin check . --json
orca plugin dev watch . --check --shot ./.orca/shots --json   # 需要 --approve
```

源码：`src/shared/`（schema、运行引擎、作战计划编译，所有界面共用）、`src/worker/`（worker、hook、CLI 桥接）、`src/editor/`（画布）、`src/panel.tsx`（侧边栏）。
