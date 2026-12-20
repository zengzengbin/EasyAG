# Third-party notices

## Antigrative Dashboard / AG Pulse

Source: https://github.com/YOU-SHOULD-KNOW-ME/antigrative-dashboard

Reference commit: 899a7984edbd43cc7a366a67936e80d30c2050cd

Process/socket parsing in `src-tauri/src/backend/process_control.rs` and local
composer geometry checks in `features/context-widget.js` are adapted from this
project. EasyAG does not bundle its installer, SDK or plugin runtime.

MIT License

Copyright (c) 2026 AG Pulse contributors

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

## Antigravity Chinese Localization (yiheng8023/antigravity-chinese)

Source: https://github.com/yiheng8023/antigravity-chinese

Reference commit: b7d7e081c2520bdda59c9fb980439b7ab57f0dad

Entries that both community dictionaries agree on were merged into
`dicts/ui_v2.json` (terminology normalized to EasyAG conventions).

MIT License

Copyright (c) 2026 Antigravity Chinese Localization Contributors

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

## antigravity-zh (zhonghugo/antigravity-zh)

Source: https://github.com/zhonghugo/antigravity-zh

Reference commit: 4ed46dd184dcf8c7e9b4f353e47e72d1dcad9bce

Entries that both community dictionaries agree on were merged into
`dicts/ui_v2.json` (terminology normalized to EasyAG conventions).

MIT License

Copyright (c) 2026 zhonghugo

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

## Rust ecosystem

EasyAG v5 uses Tauri and Rust crates including tokio, reqwest, rustls, serde,
chrono, regex, sha2, uuid, dirs, windows, and tokio-tungstenite. These components
remain under their respective MIT/Apache-2.0/BSD licenses. The exact versions are
recorded in `src-tauri/Cargo.lock`; license texts are available from each crate's
registry source. EasyAG v5 does not bundle a Node.js runtime.
