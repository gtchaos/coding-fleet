# Third-party notices

Coding Fleet's [license](LICENSE) covers its own code. The following notices apply to code adapted or distributed with Fleet.

## Adapted source

[Orca](https://github.com/stablyai/orca) · [Original MIT notice](src/store/db/ORCA-LICENSE)

- Fleet adapts code from the [orchestration store](https://github.com/stablyai/orca/tree/fe38095e5c3a75c80251d8293406332fc15be388/src/main/runtime/orchestration/db) for its [core tables](src/store/db/schema/create-core-tables-sql.ts), [task graph](src/store/db/schema/create-graph-tables-sql.ts), [ID generation](src/store/db/generated-id.ts), [lifecycle transitions](src/store/db/lifecycle-transition.ts), [mailbox delivery](src/store/db/messages/mailbox-delivery.ts) and [priority ordering](src/store/db/messages/message-priority-order.ts).
- Fleet's [agent-facing message fields](src/runtime/orchestration/protocol.ts) adapt Orca's [message payloads and views](https://github.com/stablyai/orca/tree/87e1f0d1c3faea1b35e62f95cb996bf62764d0e0/src/cli/orchestration/messages).
- The [Antigravity adapter](src/agents/agy.ts) follows Orca’s patterns for recognizing quota and provider errors.

## Bundled packages

Release archives include the runtime packages selected from the [lockfile](https://github.com/gtchaos/coding-fleet/blob/main/package-lock.json). They retain the license files shipped with each package, including the platform builds of `@lydell/node-pty`, `get-east-asian-width`, `uqr`, `marked`, `prismjs` and `marked-cjk-friendly`.

The following two packages share the MIT terms reproduced below.

### [Pi TUI](https://github.com/earendil-works/pi/blob/v1.11.0/LICENSE) · `@earendil-works/pi-tui` 1.11.0

    Copyright (c) 2026 Earendil Inc.

### [xterm.js](https://github.com/xtermjs/xterm.js/blob/5.5.0/LICENSE) · `@xterm/headless` 5.5.0

    Copyright (c) 2017-2019, The xterm.js authors (https://github.com/xtermjs/xterm.js)
    Copyright (c) 2014-2016, SourceLair Private Company (https://www.sourcelair.com)
    Copyright (c) 2012-2013, Christopher Jeffrey (https://github.com/chjj/)

### MIT terms for Pi TUI and xterm.js

```text
Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Agent icons

Selected SVGs from [Lobe Icons](https://github.com/lobehub/lobe-icons), @lobehub/icons-static-svg 1.107.0. All trademarks belong to their respective owners.

MIT License

Copyright (c) 2023 LobeHub

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
