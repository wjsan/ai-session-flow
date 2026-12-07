---
description: Pause this session on the board (🟣 paused) until your next prompt
allowed-tools: Bash(node:*)
disable-model-invocation: true
---
!`node "${CLAUDE_PLUGIN_ROOT}/dist/ai-session-flow.mjs" attention paused`

<!-- ai-session-flow:pause -->
The session is paused on the board. Reply only: paused.
