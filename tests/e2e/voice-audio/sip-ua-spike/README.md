# SIP UA media spike

規格固定為 [PR #3847 的 35e4cfa5](https://github.com/ajoe734/drts-fleet-platform/tree/35e4cfa5c33ca24f6a63f38693d06f28a9c3a7ad)。實作基底為 `origin/dev` 的
`3ce3495f405a21e89160dc170a35d8edabd4b5b4`。

這是隔離的 SIP/RTP 媒體試驗。PJSUA2 2.17 是待實測的候選。PBX 使用 #3821 的 Asterisk 22.12.0 package 與 module manifest，沿用 #3813 的雙向錄音補丁。
[#3832](https://github.com/ajoe734/drts-fleet-platform/pull/3832) 的淺 checkout 來源核對仍在原任務處理。
