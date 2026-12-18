# SR-ACCEPT-001 驗收證據索引

核對基準 `a9fe501a14bc84e17fd06f0c7728892095e9c16d`。看板時間 2026-12-13T10:26:39Z。

> **SR-ACCEPT-001-DEV 前置版（非正式總驗收）**：原卡 `SR-ACCEPT-001` 仍為 `todo`，其 `full_system_candidate_sha`、`full_system_role_journey_evidence` 未取得。本檔由 Pi 從 `/home/lupin/.local/state/development-supervisor/work/docs/04-uat/system-remediation-20260906/SR-ACCEPT-001.md` 取回；原始草稿 SHA256 `081d6ca08401535eb1abba2ac5254d7882e5dd9cb644c4a89dcedfe0d47c463e`，未刪除原草稿的前置索引、R5 型別查證順序或 PostgreSQL 收據定位。接回位置是本檔的前置表、問題映射與下方的待驗清單，合併後供原卡 owner 參照；本卡不代行原卡的遠端操作或 acceptance 簽收。

## 尚待核實的前置

共 107 項，15 項仍在活動看板，92 項已核對歸檔欄位，詳見下節。下表的版本僅證明已進入基準。

| 前置任務 | 看板狀態 | 已核對為基準祖先的 merge SHA |
| --- | --- | --- |
| SR-LIVE-ENTRY-001 | blocked | 尚無 |
| SR-LIVE-MAIL-001 | acceptance | d579f74831c16b24edde920083fa8e3360f454fc |
| SR-LIVE-PUSH-001 | blocked | 尚無 |
| SR-LIVE-DOC-001 | blocked | 尚無 |
| SR-LIVE-FINANCE-001 | blocked | 尚無 |
| SR-LIVE-DRIVER-001 | blocked | 尚無 |
| SR-LIVE-FORWARD-001 | blocked | 尚無 |
| SR-LIVE-OPS-001 | acceptance | 89502f7fc0ebf920db5143ef9568b9ad3d03a04d |
| UV-EXEC-028 | acceptance | f4952385c4cfdbea142e426b33e5cd5d40b4e7a4 |
| SR-LIVE-INVOICE-MAIL-20261007 | blocked | 3f9a9afc5b9b002423ea97ddfc24ab9ac05c8310 |
| SR-LIVE-GLOBAL-UX-20261007 | blocked | e7e6b85f98561e6b419d198c657018e038f2eefe |
| UV-EXEC-029 | blocked | 尚無 |
| PAX-SMS-PROVIDER-20261009 | acceptance | 51b2a05efc768ac0ab4b27e8caeb45f035f8ebaa |
| PAX-NATIVE-STORE-20261009 | blocked | 尚無 |
| DOC-LIVE-RUNNER-UPGRADE-20261005 | blocked | 8c93658f4b38d1754c3f04b0872728a153f13f3d |

### 活動前置的候選與審查紀錄

看板快照 2026-12-13T11:19:50Z 中，下列七項的 candidate_sha、reviewed_sha 與 ci_sha 相同，ci_status 均為 success。已在 Git 確認候選物件存在及上表合併版本位於基準歷史。連結取自看板，未重新查詢遠端工作或確認外部驗收。

| 前置任務 | 候選、獨審與 CI 共用 SHA | CI run / job |
| --- | --- | --- |
| SR-LIVE-MAIL-001 | 049aea5cc53116a352a023f46ee1dcb3d7d398dd | [37608348959 / 112749334933](https://github.com/ajoe734/drts-fleet-platform/actions/runs/37608348959/job/112749334933) |
| SR-LIVE-OPS-001 | d344515b9c513053734bbc723d44be3ef766eb31 | [37324244082 / 111810783237](https://github.com/ajoe734/drts-fleet-platform/actions/runs/37324244082/job/111810783237) |
| UV-EXEC-028 | b07cbe2477073672ad583184bd4271cbcc0de642 | [34529993924 / 103048115523](https://github.com/ajoe734/drts-fleet-platform/actions/runs/34529993924/job/103048115523) |
| SR-LIVE-INVOICE-MAIL-20261007 | a57d7ba0aa95864014fe3282674b45ff02482f17 | [42686237760 / 129393712250](https://github.com/ajoe734/drts-fleet-platform/actions/runs/42686237760/job/129393712250) |
| SR-LIVE-GLOBAL-UX-20261007 | 555a7f697f1a8aad07c56ceab2b1d836f7903313 | [37591870255 / 112695660950](https://github.com/ajoe734/drts-fleet-platform/actions/runs/37591870255/job/112695660950) |
| PAX-SMS-PROVIDER-20261009 | fe549b07fd8d18e25f074c5d84c7d551fa152a28 | [40160975243 / 121072276816](https://github.com/ajoe734/drts-fleet-platform/actions/runs/40160975243/job/121072276816) |
| DOC-LIVE-RUNNER-UPGRADE-20261005 | 992975969b8e32c402d9a776ee7b090c20724a82 | [37558971498 / 112592020246](https://github.com/ajoe734/drts-fleet-platform/actions/runs/37558971498/job/112592020246) |

### 開發任務的唯讀重核（2026-12-13T12:01Z）

對原卡 `ai-status.sh show SR-ACCEPT-001` 取得的 **107 個相依 ID** 逐項與本檔表格比對，無遺漏或重複：從 canonical `/home/lupin/workspace/drts-fleet-platform/ai-task-archive.jsonl` 以 ID 查得 92 筆 `done`；其餘 15 筆用同一 release 的 `ai-status.sh show <ID>` 唯讀核對，**11 blocked、4 acceptance、0 done**。上表的 15 個狀態與 merge SHA 均符合活動看板，7 個有候選的活動項 `candidate_sha = reviewed_sha = ci_sha`、`ci_status = success`，run/job URL 與表格相符。`git rev-list a9fe501a14bc84e17fd06f0c7728892095e9c16d` 含 **88 筆歸檔來源項 + 7 筆活動項**記載的 95 個相異 merge SHA；另 **4 筆歸檔項**的 `merge_sha` 為 `not_applicable`（下方四筆表），**8 筆活動項**尚無 merge SHA（上方狀態表）。故 107 = 88 + 4 + 7 + 8；不得為不適用項或尚無版本項捏造合併版本。此為 **本機 Git 物件／看板欄位核對**，不是對遠端 CI、部署、provider 或角色操作的重跑；基準為已在本工作分支歷史中的祖先，不等同最新正式環境版本。

**Codex2 退修重核（舊候選 `600ff54c698842771f3f1c4f7225e8f9507df997`，PR #3890，generation `8d5beb98f65c4f1b81b63e4e7371aa3f`）**：舊句將 92 筆 `done` 全數說成有 merge SHA，與歸檔四筆 `not_applicable` 矛盾。以 canonical 歸檔、目前 release 的逐卡 `show` 和基準歷史執行下列唯讀定位；`timeout 90s python3 - <<'PY'` 的退出碼 **0**，輸出 `PASS 107=88+4+7+8; 95 distinct ancestors`。舊候選的文字核對失敗 → 本版將不適用與尚無版本分列；此檢查不是外部驗收。重跑時看板可能更新，應同時保留執行時間與當時狀態。

```bash
# 在本 repo 工作樹執行；僅讀 canonical 歸檔、逐卡 show 與本機 Git
# 檢查 shell 退出碼
timeout 90s python3 - <<'PY'
import json, re, subprocess
from pathlib import Path
cli = '/home/lupin/workspace/drts-fleet-platform/.artifacts/releases/orchestrator-47612d0a153f/tools/development-orchestrator/bin/ai-status.sh'
base = 'a9fe501a14bc84e17fd06f0c7728892095e9c16d'
def show(task):
    return json.loads(subprocess.check_output([cli, 'show', task], text=True))
ids = show('SR-ACCEPT-001')['depends_on']
assert len(ids) == len(set(ids)) == 107
archive = {x['id']: x for line in Path('/home/lupin/workspace/drts-fleet-platform/ai-task-archive.jsonl').open() if (x := json.loads(line))['id'] in ids}
active = {id: show(id) for id in ids if id not in archive}
sha = re.compile(r'[0-9a-f]{40}\Z')
a = [x['merge_sha'] for x in archive.values() if sha.fullmatch(str(x.get('merge_sha')))]
n = [x['id'] for x in archive.values() if x.get('merge_sha') == 'not_applicable']
b = [x['merge_sha'] for x in active.values() if sha.fullmatch(str(x.get('merge_sha')))]
c = [x['id'] for x in active.values() if not x.get('merge_sha')]
assert len(archive) == 92 and all(x['status'] == 'done' for x in archive.values())
assert len(active) == 15 and sorted(x['status'] for x in active.values()) == ['acceptance']*4 + ['blocked']*11
assert (len(a), len(n), len(b), len(c)) == (88, 4, 7, 8)
assert len(set(a+b)) == 95 and set(a+b) <= set(subprocess.check_output(['git', 'rev-list', base], text=True).splitlines())
print('PASS 107=88+4+7+8; 95 distinct ancestors')
PY
```


## 歸檔前置的版本核對

依 ai-task-archive.jsonl 的任務 ID 逐筆比對。下列 88 筆皆為 done，candidate_sha、reviewed_sha 與 ci_sha 一致，ci_status 為 success。owner 與 reviewer 欄位不同，merge_sha 均列於本基準的 git rev-list。執行編號取自 ci_run_url，未列工作編號時以 — 表示。尚須回查原始審查、CI 工作結果與實測收據。

| 前置任務 | 候選、審查與 CI 共用 SHA | 負責人 / 審查者 | CI run / job | merge SHA |
| --- | --- | --- | --- | --- |
| SR-RELEASE-001 | faac154d2cee5c021d3bebf977bf6ba54f18000c | Claude2 / Claude | 34922992090 / 104234962893 | 1a55a132ecfb2d9b971a0e4c1022b455d8bc666e |
| SR-LIVE-MAP-001 | 883cb97e0f259cc0dc78d97258c7e2b01718ef03 | Codex / Claude2 | 36659751733 / 109711666850 | 96db6cf7160ab28d436f0ee0b165a765b301c9a0 |
| PUSH-CHANNEL-PG-QA-20261006 | 3d2e3f19a3624b857b7b11da6dda75e734c60df5 | Codex2 / Codex | 37743353330 / 113198979193 | 8b87917346d046ea46bd6d0559a0d34e7b4331d8 |
| SR-GCP-ARTIFACT-ACTIVATION-20261004 | 60376bf155eb60c8e60d3bfa318629356d1d5533 | Claude / Claude2 | 37557454749 / 112586861185 | 0be15c0adfb6b228d92c18a3263b45b8086dcbb6 |
| C125-REAL-UPLOAD-STORAGE-20261005 | dcd5cdebc291ff5e247fc156f467e059da513d1f | Claude / Claude2 | 40616123189 / 122578906507 | 2f16b4f12ddd0732e0eab2d48874136054b18854 |
| SR-OPS-CAPACITY-FAILCLOSED-20261012 | 62cf0c4ef3d0e5c79e2d169987f8a121631e9ae2 | Codex2 / Codex | 38374854460 / 115220570624 | 3849e6f301cdcd1a71466eb1667c41bfc885c26b |
| PAX-ACCOUNT-SESSION-20261009 | cfb0dc30c49868a576d7fc5a802d2c72f9c20687 | Codex / Codex2 | 38006956323 / 114077930279 | ce5b3e63d05c0494413d17db2ff16035a55ab924 |
| PAX-FARE-QUOTE-20261009 | 661305b2e22ea29ccac10db96520e4b9c4f31d5f | Codex2 / Codex | 38021927841 / 114124628786 | 7991c0e01c6a3778bcc69a28bad0fc2d506499e9 |
| PAX-QA-20261009 | 1cfad7006199f214ec3e6dd87628fb6982f4230e | Codex2 / Codex | 38567573364 / 115864076304 | 49d848ab28d6dd844590aa16ab89ffbc9eeec255 |
| PAX-PSP-ADAPTER-20261009 | 4ff3486310eacaf4d8f5e69a7cf7974156391441 | Claude2 / Claude | 40186279753 / 121148432011 | ebfc8f424c8c5eadb3ab19dbc9eb5ad5a5070c85 |
| PAX-FUNCTIONAL-DEMO-20261013 | f13dcc068bab4e668b93dcb2b22675a7bd3cf6aa | Codex / Codex2 | 38340071872 / 115108836791 | 713c49907bc576c912e3a3064722db8a6cdcd3cf |
| APP-MISSING-ACTIONS-20261013 | e5b40aa3110026ec931a086b96735147db546512 | Codex / Codex2 | 38342290228 / 115115755551 | 2198f21f982e232abff150387f136224c12950c0 |
| PLATFORM-MISSING-ACTIONS-20261013 | 850d2fd4113a4efb7bbdb8594b8be62108bbc4a0 | Codex / Codex2 | 38342398640 / 115116096688 | 410f5cd29cabaa0b79531c50811070c3a8a3f879 |
| EXTERNAL-SERVICE-DEMO-20261013 | 21d80229f3cfd4455d5e093b268e89945afcfb31 | Codex / Codex2 | 38341466470 / 115113180276 | 7a3fdff5cda84ca3432ef91f902360c5c90098aa |
| FUNCTIONAL-RELEASE-RETRY-20261013 | 72f7cb505898cc78f712e37d55883a736bba4db3 | Codex / Codex2 | 38344866946 / 115123798041 | f9b1dd990762659e8b421d061cb26bcad42d7f27 |
| FLEET-STATEMENT-DECISIONS-20261013 | aef6d91f739254dafe015140461cf6b8fac91bae | Codex / Codex2 | 38376735918 / 115226899422 | 108766390714775d2cdaeab390bf0ff5c4590d1b |
| FLEET-OVERVIEW-REVENUE-ACTIONS-20261013 | 487074e91582fe5780a8c570a9e081e63fa4cd03 | Codex / Codex2 | 38383473374 / 115249379058 | 116132df18b6bc0b64bb3311a44a84697c653985 |
| P5-FARE-MANAGEMENT-20261013 | 97f38e650948ea7aed447a08a0f4089b5ac98115 | Codex / Codex2 | 38389338909 / 115268942254 | e9e8bdfe4e64ff24b0e4a47705b4d426907a04ae |
| DRIVER-STATEMENT-ACTIONS-20261013 | 349aa01ca5b034c0bced7f8b807e41e5b8e39bd1 | Codex / Codex2 | 38389769592 / 115270387491 | 03b99f0effda643df0a3dff0b2890c09e9c800a4 |
| OPS-DRILL-SWEEP-CREATE-AUDIT-20261013 | 9bac5f14d0c4ee667c18eee69a00ab09630613d6 | Codex / Codex2 | 38381709640 / 115243486363 | e6a53e8d27f0aa87bf7a9616f1ac1d3461402cfc |
| SR-REFERRAL-EMBED-HYDRATION-READINESS-20261009 | e8fcaa22d8ba4d8fd7400a9913b9becb2d067241 | Gemini2 / Claude2 | 37903074523 / 113729940161 | 4a166f3ed2a7000061acc737ee475ae3c47dca56 |
| SR-OPERATIONAL-EVIDENCE-RESTART-20261014 | 0a27f182ba3b8c898c9db5838dcb6abb72c87531 | Pi / Codex | 38495837760 / 115631269463 | 5559845b61f9daaeb7efe4526122ce39e9314561 |
| FLEET-DOCUMENT-EXTERNAL-DEMO-20261014 | faa3ad377a0d8327951bad0e9a14d96840334ea2 | Codex / Codex2 | 38495724807 / 115630922631 | db212a3d6e6a0eced76fe2cebb0c05a46b8511c1 |
| PAX-RECEIPT-COMPLAINT-20261009 | b68ead3d782046522e12752a1cd6d0cd35e8d97f | Claude2 / Claude | 38534358216 / 115754069022 | 835f6c1ba02460655b3af28b76dfdbd1eb3d77ce |
| PAX-WEB-RIDE-UI-20261009 | 0660ce29d219d6757ed975618d39f9eba7498804 | Claude2 / Claude | 38549305233 / 115803074682 | f37843e08b9b23e4877c3692ff62021076a8ef35 |
| PAX-SHARED-ORDER-FLOW-20261015 | 298b3bbd152e6379b25c11677258d17b001e39c0 | Codex2 / Codex | 38687729215 / 116273582317 | a8d9a55dc30c6cf9d37145e4f46ac98c12e6c8b1 |
| PAX-REVIEW-SHARED-ORDER-DEMO-20261015 | 85584555e07df241ad4dc94bbf7914bbc85b44c2 | Codex2 / Codex | 38798385648 / 116651845281 | cd9cae5d3e5daf221258dd186563db5154f5e308 |
| BANK-STATEMENT-CONTRACT-READBACK-20261015 | bbd829c564b7c781d6fb91bf0cbff7362753a25f | Codex / Codex2 | 38703073924 / 116316319758 | a64749b436f2d9ca96c69c80f918e663fa6e8755 |
| BANK-USER-MANAGEMENT-FLOW-20261015 | 41d7c498e0ef1a47e66eb3ddacf8106abb6131af | Codex / Codex2 | 38725041704 / 116400333818 | 2c36cad43376f848bd2a7edc06e27369c060c819 |
| FLEET-DATA-FILTER-PAGING-20261015 | 6b2610442b1002b7eb0eb514964beecac56e0899 | Codex / Codex2 | 38707546387 / 116330956586 | 386eaa45213cd0c67e9b9e5b3bcd9b01a3195b09 |
| CHANNEL-STATEMENT-MINOR-PRECISION-20261015 | cc0505b79ca1f43a5bb27843619de67b6f4abd1f | Codex / Codex2 | 38706357680 / 116326638201 | 27374d8b48598af21b6ad0b747077dc4ad782056 |
| TENANT-BOOK-PERSISTENCE-ACK-20261015 | 3bd9a6bf28dd12a07e7b2c78bcda1fb5935223ca | Codex / Codex2 | 38708785118 / 116345536093 | ed70d73a03dd224e109867c99b7d04128484a3fe |
| FLEET-TRAINING-AUTHORIZED-CALLER-20261015 | 6e682f1b1f569813df4bd694ab59ded30565f2a7 | Gemini2 / Gemini | 38720032931 / 116372035575 | afbcbba5de66f7ce0099ae9e3d92790d45f69028 |
| REPORT-JOB-ARTIFACT-DATAFLOW-20261015 | 265371ee62abd6ce7e61f964867106edc34eeb7f | Codex / Gemini | 38714200352 / 116362534494 | df77ae3586694b9ad753eecf2b3ceab3fbfacb90 |
| PRICING-DRAFT-AND-PUBLISH-REASON-20261015 | 7d91da877dd636844c97c156adf35ea2f04feb0d | Gemini / Gemini2 | 38746605870 / 116481811050 | 62bd0fee263d01152d61a4bcc1eb31e1b47ebced |
| REIMBURSEMENT-CURRENT-READBACK-20261015 | 1c92dc2138a6e905fc9c71cc9b0d80d907ae896e | Gemini / Gemini2 | 38721165669 / 116375900076 | 8e56ea2db5435d57834899fca8018634b0a9fac0 |
| TENANT-INVOICE-AUTHORITATIVE-READ-20261015 | 1d214e041d186bd1ce075515778f330fe7c3b19d | Gemini2 / Gemini | 38725780235 / 116419000763 | abffadbbcba5fe236f4ae7b49ee59003910fd9b5 |
| REIMBURSEMENT-BATCH-EXPORT-RECONCILIATION-20261015 | d2852def1cc1c41ee400a1894912af1569e0c228 | Claude / Claude2 | 38762834849 / 116533105437 | b1d75b4900a63cd2aa6c6dd0ccb48874472a21b2 |
| PLATFORM-FLEET-PARTNER-PERSISTENCE-ACK-20261015 | e553bab91ccb74dc32c5335f40df28149beeb081 | Codex2 / Codex | 38724967221 / 116388429740 | 93335169fc1749194d909b3b36e30b8ac686ecdf |
| TENANT-LIFECYCLE-PERSISTENCE-ACK-20261015 | 7ba995f23a7cdfad5ce62711781b9a98362a77fd | Gemini / Gemini2 | 38730998151 / 116422522528 | 6f00bafbed2d0d63cd0cc5fe8fc4001d27aa3568 |
| TENANT-EXISTING-MANAGEMENT-FLOW-20261015 | 3895def2457747dc7a0880c4451d6bc48b4aff51 | Gemini / Gemini2 | 38749636032 / 116473348021 | ee731bba06354c219faed83a78db002e7a33144e |
| ADAPTER-REGISTRY-COMMAND-AND-FRESHNESS-FLOW-20261015 | 804078b99da7de1148dcc7d58ec117eb5db76059 | Gemini / Gemini2 | 38769091693 / 116553632352 | 6dfff99fcc8f54d10fc18c1f19c5bcfabeb57add |
| SERVICE-AREA-PREVIEW-OPTIONAL-DESTINATION-20261015 | 0bf1e76ec9e34046bbf9c16d3f55094a19975445 | Gemini / Gemini2 | 38759125675 / 116520300371 | 431966bdf2728a76f7b03907974a124ab4a48ae7 |
| SERVICE-PRODUCT-PERSISTENCE-ACK-20261015 | 3a99b69c95694cf0943977b4a6f473111c51149f | Gemini / Gemini2 | 38729884749 / 116421919676 | 48980f0efa0a6572e21b93ada16a123a2a77399b |
| PAX-DESIGN-V2-20261015 | 2d6d6f10df60c777b258f0c8bb931c140bd8340d | Gemini2 / Codex | 40093347342 / 120870392933 | 5633d6e752e84c4dab873a5a8bcc7e83edf30922 |
| PAX-FARE-COPY-20261015 | 80f0e8e24a14c8c70e6a31330a9434d0d2ef906e | Codex2 / Codex | 39336158055 / — | 143663e632ac166e729cc45dbe5d1f52c3c99138 |
| C073-OFFBOARDING-FINAL-EXIT-FLOW-20261015 | 22ed2c18c8e8f6a4d59c0a2debcc52f9559fb7b1 | Codex2 / Codex | 39218989671 / 117949766125 | 8aaf453a1a5c4ea0b5e3a08c95b563a3018a01c9 |
| PLACARD-PRINTABLE-CHINESE-CONTENT-20261015 | 9baa7d24e6e8ba75364526cf27fcbbb4015ca1fd | Gemini / Claude | 38785513035 / 116611684201 | ef86c38337d675b2c180689eac3333c1d78d8e9b |
| NOTICE-FLAGS-CANONICAL-DELIVERY-FLOW-20261015 | 40ac8bbe5ac5160ea49b5fa596427ea902fd69ae | Codex / Claude2 | 39160930740 / 117774503117 | 8daa6668b0add8f8416ee7c1ebdf0b3d0d462896 |
| REMITTANCE-FINANCE-PROOF-UPLOAD-FLOW-20261015 | a0dd81949ed5a997d06b4ee36243c6230141198b | Codex2 / Codex | 39224316882 / 117967378848 | 007ba4d2dce7bd7161e504151e803b0339720c53 |
| SERVICE-AREA-POLYGON-HOLES-FLOW-20261015 | dfda4246c75da9398e7403c575766435f82db8ea | Codex2 / Codex | 39228694466 / 117981146493 | c0275ee2e7701a02d3b8749c00b77dffa10645c5 |
| RECONCILIATION-ISSUE-PERSISTENCE-ACK-20261015 | 88b5b02af04c7c63324b0e4ffe7a9078c2661eca | Codex2 / Codex | 39213414200 / 117931678140 | 729375e76b49827d5a752282b93371fe6aa3fd20 |
| PAYMENT-DETAIL-MINOR-PRECISION-20261015 | fa69eb136312827aefb8dc85d73ff2f8b99f846d | Gemini / Gemini2 | 38745753586 / 116458832744 | 4ec4a58e576f427779a9e7e3038a6a4b98803705 |
| BILLING-MONTHLY-BATCH-RESUMPTION-FLOW-20261015 | 215ea80898acdc8c67847973aa0f360eb38a374c | Codex2 / Codex | 39238325163 / 118012758167 | 79daefbf5097e0622320762d2f02fd094969e3aa |
| P5-DISCLOSURE-REVIEW-CANONICAL-FLOW-20261015 | 23e7cfef8d42ad8ecd812c6dfcb60e34b55b7b65 | Codex2 / Codex | 39235946080 / 118005185494 | 8e69f77c4e6c5149365553f423709ac587ca63da |
| PUBLIC-INFO-VERSION-CANONICAL-ACK-20261015 | 35ec8df86462aa9cf50ab65d1daa20eae51397ee | Codex2 / Codex | 39201419547 / 117894998990 | f87d373ea5db393d1ec0ab6a4fbdf9d138382914 |
| EVIDENCE-RETENTION-LEGAL-HOLD-CANONICAL-FLOW-20261015 | 0fabc598046c4ca545261bc5f0654204b221b6eb | Codex / Codex2 | 38759079074 / 116505800446 | 409bad360e89ec4e8e6e48c337f42295e15210d8 |
| PARTNER-REFERRAL-RATE-CANONICAL-SETTLEMENT-FLOW-20261015 | 7b5becd1c984a2b6097645480d0f2c15fc5cd51a | Codex2 / Codex | 39251168186 / 118055098196 | 72d88e2820bb0c5417051774fa25f5bab6ec79b2 |
| HEALTH-OBSERVABILITY-SOURCE-TRUTH-20261015 | 099aa49824a43a2bcc560ca505a0f897069b210c | Gemini / Gemini2 | 38757965597 / 116501343424 | 0fd530316c0f24fe1516c2533a21ea37e0b89cd5 |
| ENVIRONMENT-SOURCE-TIME-USER-COPY-FLOW-20261015 | a26cc7931bad96271a3a00138c60e9319c6b5a93 | Codex2 / Codex | 39197536360 / 117883432853 | 6af6dc9584339cfd6d97df05798b204a735f2754 |
| REGISTRY-EXPIRY-BACKLOG-INTENT-RECOVERY-FLOW-20261015 | d00888ba9b4f27362a47f4a1cfbaf2cc0c81adc1 | Codex2 / Codex | 39247835264 / 118046658728 | fff4085f1c957a3b5113540d1c434a658fb735d2 |
| TENANT-RULES-SLA-WEBHOOK-DURABLE-FLOW-20261015 | 8fb4146763e816dd8f87968d2e89256e6cfed92e | Codex / Claude2 | 39159025702 / 117768192608 | 93ed9d8e85bde96726ab414206abe1843e21f229 |
| ENTERPRISE-MAIN-FORM-ACCESSIBILITY-FLOW-20261015 | 8aacb91eef87abef647f91160e4902196be6d227 | Gemini / Codex2 | 38757981752 / 116501606000 | ad918a032b5146595a2f73b9ef910859444d6e1b |
| TENANT-PRIVILEGED-GRANT-SESSION-CONSUMER-FLOW-20261015 | 1e0afd00df577f65598fd5bdce02bd41919e79a5 | Codex2 / Codex | 39313600987 / — | 06b16b1b3cddd1521d8fd8a6992727a82bebbac0 |
| HOST-OWNED-VIEW-AUTH-AND-AUTHORITY-FLOW-20261015 | 44b2a45bb53fe47d5c7d2ca5a6b3947c7228da98 | Claude / Claude2 | 38781176813 / 116581465416 | 7b30ce6a3df4a9a9638cfc824e09b3f60f6baf93 |
| APPROVAL-MAIL-DURABLE-DELIVERY-READBACK-20261015 | ce994f5e064b3322cab25ebb8aad76551c7f72af | Claude2 / Codex | 38770586938 / — | f8455c3b1ef0be7849e97f30654fdb0219964533 |
| ENTERPRISE-BOOKING-AUTHORITATIVE-JOURNEY-FLOW-20261015 | 71ff9d17d5eb0ee013926dfc1375b7c531e74b7a | Gemini / Codex2 | 38780943407 / 116581061259 | dc2775838f2d058dc1edaea7b21ba65dbe27414a |
| TENANT-BOOKING-LIFECYCLE-CANONICAL-FLOW-20261015 | ecf92d137aec7c16439784ff8b91b478cc94ff76 | Codex2 / Codex | 39208318200 / 117915903580 | 88bde9b6df9826d6a52b5297ebbc91b692ff112e |
| TENANT-BOOKING-MASKED-DRIVER-CONTACT-FLOW-20261015 | 4bca3ef87b33fe2e3b6c1bbad4ec43991b800e5f | Codex2 / Codex | 39226771795 / 117974858822 | a78ce4317a0d83e21af47b4122e35c2909d465c2 |
| BANK-BOOKING-AUTHORITATIVE-READBACK-AND-PAGING-20261015 | 700baa5c866d91d7f714f39221ffd0d6586b48e2 | Codex / Codex2 | 38796645606 / 116648667572 | 127925f37dd89da695b37f3324b31da38f47a58c |
| COMPLAINT-CANONICAL-LIFECYCLE-AND-ACK-20261015 | c228003b0e1e67f74322d091e3d06c3f73b2e9e5 | Codex2 / Codex | 39327013267 / — | 9883d8381a7b690c537accc524d4c7cbe3ad3b98 |
| SOS-DUTY-CANONICAL-ACK-AND-READBACK-20261015 | 75afe23f29d827a316350cca5e0fa0c28ba41942 | Codex2 / Codex | 39197437391 / 117883133855 | c6e4bc7b771907a577fad9e1135d8f3287e0a80a |
| OPS-ATTENDANCE-REVENUE-CANONICAL-FLOW-20261015 | 1f06f861bd91a716e2f72c5402eee8c0c1bdc378 | Gemini / Gemini2 | 38781639388 / 116597854968 | 6eaa96168580242ca356f83a393ae08095876b03 |
| FORWARDED-ORDER-DURABLE-ACK-AND-NATIVE-RACE-FLOW-20261015 | 8c965684396184163ee874d41496e2fc5bbdaf1a | Claude2 / Codex | 39165894402 / — | 71e540d900a4a6fe6dda267ab03840adce9d40a9 |
| OPS-SCHEDULER-QUEUE-CANONICAL-FLOW-20261015 | dbaa4af8d6aeef21b29b25939d9f515ba488e9c0 | Codex2 / Codex | 39239805910 / 118019137546 | 753679d127fda18dcd17a8cb3104d38d245eabd2 |
| INCIDENT-SUPPRESSION-CANONICAL-DISPATCH-FLOW-20261015 | 7829366e05b7bde3e72dea06e2ea3ba3fc42e4a6 | Codex2 / Codex | 39266027280 / — | 1c0c3f954e5d067156732ce973ccc8cbcc2b02c6 |
| REFERRAL-EMBED-VERIFIED-SESSION-CANONICAL-JOURNEY-FLOW-20261015 | fee0b9edbb7cfad8856b08ce245e609708228224 | Codex2 / Codex | 39358325600 / 118418282243 | 2a443eaf8622eabe07d1819f84f7be8a6c1e7675 |
| DRIVER-SHIFT-CANONICAL-STATE-AND-COMMAND-FLOW-20261015 | dfde08e708f401a9ec29935c723a3c32399a2ec3 | Claude / Claude2 | 38856143535 / 116827925597 | b067d254926abaab458cd86a4aaa10f11031c419 |
| DRIVER-SETTINGS-CANONICAL-SAVE-ACK-AND-READBACK-20261015 | a964f6741757c0c561e7390889fd5d449a017412 | Gemini / Gemini2 | 38787718444 / 116603935859 | 998ab2f638a59fd5eea5e76f8e8ed5dc604b4839 |
| DRIVER-EARNINGS-PERIOD-AND-CANONICAL-READ-FLOW-20261015 | 396c9713f8bb65ee1da01ba11246d355b0741ba1 | Codex / Claude2 | 38836230143 / 116773132951 | 00432fcc867fece022bfc1a264cc9b591d55fdd3 |
| DRIVER-ACADEMY-ACTUAL-MATERIAL-READER-20261015 | b59610b1ddc1d0c406084c65fbf219b33c923ff2 | Codex / Claude2 | 38840347639 / 116778754466 | 5d98c5b3cb65c0164d27b9646b9b956bf87ef370 |
| FLEET-PORTAL-VERIFIED-PRINCIPAL-CANONICAL-CALLER-FLOW-20261015 | 77a42b71f30290752ec6f156ba7020933a9ac159 | Codex2 / Codex | 39286308055 / — | ee1c2149d6bc8ac84fee9a31c362125f037024ea |
| DRIVER-CREDENTIAL-PREEXPIRY-REMINDER-FLOW-20261015 | 804f655694ca86cbdfb1757df79554f984dc82ec | Codex2 / Codex | 39286213734 / — | c05c6e133d8066abea349b2285ac653eadef8015 |
| PLATFORM-SESSION-REVOCATION-BROWSER-CSRF-FLOW-20261015 | bb16311f77f9792501b1af41a7a358b3df05a8dc | Codex / Claude2 | 38848615322 / 116805029454 | b0f21c0b475e506a881cd1a9ad08e252b167727d |
| REGISTRY-CONTRACT-INSURANCE-EXCLUSIVITY-CANONICAL-ACK-FLOW-20261015 | d20353f5ff94499b2436efcad7d7d9133485d70c | Codex2 / Codex | 39298534454 / — | b113049df738e353c7f002bdc05df5fed8399a0d |
| TENANT-LOCALE-OPERATION-AND-TIME-PRESENTATION-FLOW-20261015 | 4f7311d1b74e72eb2794a6fac3a1969cbc9cf060 | Codex / Claude2 | 38830004833 / — | b7d6b04b18a4a6b0cc47c37ba426bc5ad468e952 |
| BILLING-PDF-CHINESE-PRINTABLE-CONTENT-20261016 | 02700f9f783fc8bbd4e91f74ce7b56ce5eb59502 | Codex2 / Codex | 39215216871 / 117938353480 | 1d055c6a6b37b67809d5f56859f8fc1496e612da |
| SERVICE-PRODUCT-CANONICAL-CONCURRENCY-AND-READBACK-20261016 | 66c8d29707ff1c22f502032bf2252a55603a123e | Codex / Claude2 | 38852615312 / 116816977518 | 909e3006d43cdb43295f819e050850de2f0bd342 |

### 無候選版本的歸檔項目

四筆歸檔均為 done，候選、審查及合併版本欄標為 not_applicable。逐筆對照 ai-task-archive.jsonl 的 required_acceptance 與 acceptance_evidence，13 個要求鍵均有紀錄。下表列出歸檔所指的原始收據，尚待核對遠端 run。三份報告只涵蓋決議與交接，實作及執行結果仍須另驗。共享 dev 紀錄不能抵作正式環境驗收。

| 前置任務 | 審查者 | 已記錄鍵數 | 歸檔證據範圍 |
| --- | --- | --- | --- |
| REMITTANCE-PROOF-ACTOR-AUTHORITY-20261015 | Claude2 | 2/2 | 上傳與審核權責報告及實作交接，獨審紀錄 SHA256 `60839b3112cb401e28ecb6540607d2ecaaafbf4eef28fffe2e68647b0eff86b8` |
| SR-SHARED-DEV-CURRENT-FIXES-DELIVERY-20261015 | Gemini | 7/7 | 共享 dev 部署與操作驗收同一 run 40176220695，版本 `a852615e5737b8bb47f90a95c0e1a1ae872c8cec` 已在本基準歷史中 |
| SERVICE-AREA-HOLE-CONTRACT-DISPOSITION-20261015 | Codex2 | 2/2 | 服務區孔洞契約報告及實作交接，獨審紀錄 SHA256 `7353a5b9bd1f5973ab1380e02f5907db2885961bdfbaf48e625f542e9e6d27e6` |
| REFERRAL-PRODUCT-QUOTE-CONSUMER-BINDING-20261015 | Codex2 | 2/2 | 報價與使用端綁定報告及實作交接，獨審紀錄 SHA256 `88c41880bd8785875c1bdec1ab8229314244233153a60f486747932e261cf75f` |

### 決議與後續實作

三份獨審收據原檔的 SHA256 均與上表相符。C081 與 C106 取自 20261015T1114 封存檔，C081 依硬連結讀取目標內容。報價採用後續通過獨審的 R5 決議。下列提交均已納入本基準，連結指向各自的驗收文件。測試檔只供定位，仍須核對當次執行結果及環境。

| 核對項目 | 合併提交 | 回歸測試 |
| --- | --- | --- |
| C081 財務上傳與批次綁定 | [007ba4d2d](REMITTANCE-FINANCE-PROOF-UPLOAD-FLOW-20261015.md) | `tests/unit/system-remediation/sr-proof-001/sr-proof-001-finance-upload-remittance-proof.test.ts` |
| C106 孔洞契約與地圖繪製 | [c0275ee2e](SERVICE-AREA-POLYGON-HOLES-FLOW-20261015.md) | `apps/ops-console-web/tests/unit/google-map-base-layer-polygon-paths.test.ts` |
| R5 沿用乘客計程車政策，核對報價綁定、建單與讀回 | [2a443eaf8](REFERRAL-EMBED-VERIFIED-SESSION-CANONICAL-JOURNEY-FLOW-20261015.md) | `tests/unit/referral-embed-verified-session-canonical-journey-20261015/referral.native-postgres.test.ts` |

### 三份候選文件中的測試結果

以 git rev-parse 比對上表連結文件在候選、合併與基準的 blob，三組各自一致。下表摘錄原文件，尚未逐筆核對執行收據。

| 候選 | 文件記載的結果 | 驗收邊界 |
| --- | --- | --- |
| C081 `a0dd81949` | R3 九檔回歸 131/131，零略過。限定範圍的 TypeScript 與 ESLint 均退出 0。 | 尚須核對完整 CI 與外部上傳證據。 |
| C106 `dfda4246c` | 補齊工作樹相依後，免網路連線回歸 168 項通過，零失敗、零略過，含 Ops 地圖 9 項。 | Ops 型別檢查限五個根檔案，地圖測試未證明線上服務。 |
| R5 `fee0b9edb` | 330 項通過，另有 15 項原生 PostgreSQL 測試未執行。重跑的 37 項已包含在內。 | 擴大範圍的 TypeScript 檢查退出 2，兩個 API 測試檔共 210 筆既有診斷。須分別核對後續 CI、託管資料庫與實機行程證據。 |

### R5 託管測試收據定位

依 2026-10-20 候選 `fee0b9edb` 的測試與工作流程核對。兩套測試各有一組兩例的 it.each。以下為應核對的案例數，實際結果待查。

| tests/unit/ 下的檔案 | 案例 | 執行條件 |
| --- | --- | --- |
| `referral-embed-verified-session-canonical-journey-20261015/referral.native-postgres.test.ts` | 4 + 2 | hostedPaymentEnabled 依 GITHUB_ACTIONS 判斷，須核對資料庫測試結果。 |
| `push-channel-pg-qa-20261006/referral.postgres.test.ts` | 7 + 2 | postgres-harness.ts 僅讀 PASSENGER_PUSH_CHANNEL_TEST_DATABASE_URL，缺少時整組略過。 |

先核對歸檔 run 39358325600 的工作流程及 head SHA。優先查同版 ci.yml 的 product_root_unit，該工作設定兩套測試所需的資料庫環境。ci-integ.yml 未設定第二套專用變數，整合成功無法證明九例執行。四個分片的 `unit-test-results-shard-<1..4>.json` 保留期為七天，已過預定期限。優先回查已保存的報告或原工作日誌，按檔案、案例及同名出現順序比對通過、失敗與略過，保留 run、job 和版本。無逐例結果時保留缺口。

兩個工作流程的 `pnpm run typecheck` 依候選 package.json 執行根目錄 tsc 與 Turbo 套件檢查。分列該步驟的實際結果與擴大匯入範圍檢查的 210 筆診斷，後者仍需同範圍重驗或有依據的處置紀錄。

### R5 型別檢查的查證順序

依候選 `fee0b9edb` 的工作流程，先記錄事件、目標分支、當次草稿狀態、product 判定與實際 checkout SHA。PR 的 head SHA 與測試用合併提交須分欄記錄。若兩者不同，保留合併提交及其父版本，另查候選本身的結果。

| 事件 | 核對 `pnpm run typecheck` 的位置 |
| --- | --- |
| 非草稿 PR 指向 dev | `ci.yml` 的 Typecheck 步驟依條件略過。查 `ci-integ.yml` 的 typecheck 工作，須同時符合 run_full_ci 與 product。 |
| 草稿 PR | 整合流程關閉 run_full_ci。查 `ci.yml` 的 product_fast_checks 工作內 Typecheck 步驟。 |
| 其他事件 | 依實際觸發的流程及 product 判定逐步查核。保留 job ID 與步驟結論，區分略過與通過。 |

根目錄 tsconfig.json 的測試入口為 `tests/**/*.ts`，apps/api/tsconfig.json 的入口為 `src/**/*.ts`。入口清單無法證明完整匯入範圍。候選文件記載 controller 1 筆、service 209 筆，對照組共 212 筆。回查時比對原檔、診斷碼及內容，保留原檢查退出碼 2，不能只比總數。

## 44 項問題對應的能力

依 [原始問題](source/findings.json)、[新增問題](source/new-gaps.json) 與 [coverage.json](coverage.json) 的 `source_refs` 反查。[能力清單](source/capabilities.json) 的 134 個 ID 與 coverage 鍵集合一致。

| 問題 | 能力 ID |
| --- | --- |
| R01 | C001 |
| R02 | C002 |
| R03 | C093 |
| R04 | C101 |
| R05 | C007, C119 |
| R06 | C004, C085 |
| R07 | C020, C021 |
| R08 | C013, C017, C119 |
| R09 | C018 |
| R10 | C063 |
| R11 | C064, C069 |
| R12 | C067 |
| R13 | C068 |
| R14 | C083 |
| R15 | C005 |
| R16 | C093, C108, C119 |
| R17 | C040 |
| R18 | C048 |
| R19 | C048 |
| R20 | C015 |
| R21 | C016 |
| R22 | C019, C120 |
| R23 | C070, C120 |
| R24 | C013, C069 |
| R25 | C070 |
| R26 | C087 |
| R27 | C110 |
| R28 | C084 |
| R29 | C001, C124 |
| R30 | C049, C062 |
| N01 | C052 |
| N02 | C059, C071 |
| N03 | C012 |
| N04 | C058, C078, C079, C125 |
| N05 | C091 |
| N06 | C006 |
| N07 | C026, C061, C079 |
| N08 | C097, C125 |
| N09 | C081, C125 |
| N10 | C023 |
| N11 | C104 |
| N12 | C105 |
| N13 | C134 |
| N14 | C134 |

### 來源／覆蓋重核與尚缺證據（2026-12-13T12:01Z）

原始 30 筆 `source/findings.json` 的 `編號`（R01–R30）、新增 14 筆 `source/new-gaps.json` 的 `ID`（N01–N14）構成 44 個不同來源 ID；`source/capabilities.json` 的 `ID` 與 `coverage.json` 的 134 個鍵完全一致。逐筆反查 `coverage.json[*].source_refs`，上表 44 行與反向映射完全相等，沒有未知、重複或未連結的問題 ID。**52/134** 能力有至少一筆上述問題來源，另 **82/134** 的 `source_refs` 為空：它們仍列在 134 項總驗收內，不能以「不在 44 問題中」作為 pass／exclusion。`coverage.json` 的 `implementation_tasks` 和 `verification_tasks` 是工作規劃索引，不是該能力的同版通過收據；`source/*` 記錄當時的故障、需求與限制，不能當作修復後的操作結果。

本輪未取得 44 問題逐例修復的遠端執行結果、134 能力逐項 `pass` 或具理由的 `deferred-excluded`、R5 同版 PostgreSQL 逐例通過／略過及擴大匯入 TypeScript 診斷處置、全系統候選版本、正式環境角色旅程和真機／provider 收據。上方既有歸檔與七項活動表只提供**版本與收據索引**；原卡仍須用原 run/job/artifact 查證實際案例結果並以同一完整候選版本關聯環境證據。

| SR-ACCEPT-001-DEV 驗收項 | 依據／本檔位置 | 本輪唯讀舊草稿 → 前置版查證 | 檢查與結果 | 仍待原卡／候選流程 |
| --- | --- | --- | --- | --- |
| 107 前置版本與狀態；Codex2 退修：舊候選 `600ff54c` 誤稱 92 筆均有 merge SHA | `ai-status.sh show SR-ACCEPT-001`、canonical `ai-task-archive.jsonl`；前置兩表及歸檔 88+4 表；上方重核指令 | 舊版 92+7 的 merge 斷言不符四筆 `not_applicable` → 本版 107=88 歸檔有版本 +4 歸檔不適用 +7 活動有版本 +8 活動尚無；95 個相異 merge 祖先。候選／獨審／CI 一致性僅適用 88+7 個有版本項，不套用四筆不適用或八筆尚無項 | `timeout 90s python3`（上方可重跑唯讀 probe），exit 0；92 done、11 blocked、4 acceptance；未作動態產品測試 | 原卡 15 個活動任務及正式環境驗收；四筆不適用者須另驗所列收據 |
| 44 問題／134 能力 | `source/findings.json`、`source/new-gaps.json`、`source/capabilities.json`、`coverage.json`；上表 | 草稿 44 行保留；本輪 44/44 映射、134/134 ID 一致，52 有問題來源、82 無問題來源 | 限時離線 JSON／映射斷言；不是能力測試 | 逐能力通過或具來源理由的排除證據；逐問題執行收據 |
| R5 型別與 PostgreSQL | R5 候選 `fee0b9edbb7cfad8856b08ce245e609708228224` 的工作流程及上方「R5」兩節 | 草稿所記 330 pass／15 PG 未執行／tsc exit 2 原文保留；本輪僅靜態比對候選工作流程與腳本，沒有重新取得結果 | 靜態定位 `ci.yml`／`ci-integ.yml`、`package.json`；PG／型別同範圍重驗 **未執行** | 原 run 39358325600 的 job、逐例結果、210 診斷處置及同候選結果 |
| 文件差異、同候選 CI／獨審 | 本檔及下方交接說明 | 原草稿 hash 相符（247 行、SHA256 `081d6ca0…`），先以獨立 WIP 提交保存，新增前置版界線與查證 | `git diff --check`、`git diff --cached --check`（已追蹤檔含本次變更，exit 0）；提交後重跑 `git diff --check origin/dev...HEAD`；CI／Codex2 審查在新候選交接後核對 | 同 SHA CI、獨立審查與 merge 由 candidate lifecycle 記錄，不在本文預先宣稱通過 |

## 結案核對

逐項回查 implementation_tasks 與 verification_tasks。每項問題須連結基準、候選、獨審、CI、合併與必要實測的指令結果及資源 ID。逐一記錄 134 項能力的 pass 或有來源理由的 deferred-excluded，包含未連結問題的能力。缺少實測時保留待驗，不能由歸檔狀態推定通過。

尚未認定 full_system_candidate_sha 或 full_system_role_journey_evidence。

## SR-ACCEPT-001-DEV-6 比對與接回紀錄（2026-12-17）

本節由 `SR-ACCEPT-001-DEV-6`（owner `Gemini2`、reviewer `Claude2`）於基準 `origin/dev`（`eb22694eab4892f529301f83df3aca917da50f55`）追加，**保留上方全部 296 行已合併內容（含 107 項前置表與 44 問題→能力對應表），未覆寫任何既有草稿或已合併文字**。

1. **三方比對結果**：
   - **既有 `origin/dev`（`eb22694eab4892f529301f83df3aca917da50f55`）**：已收錄 `SR-ACCEPT-001-DEV`（PR #3890，merge `8594f3ffb7de4a255b6782b879d2346a460ae7db`）合併之本檔（296 行）。
   - **前次交付 `SR-ACCEPT-001-DEV-5`（PR #4022，merge `e2dd20654caaec53fc2a282738672a0ef6aade13`）**：僅變更 3 個合作方帳單離線對帳測試與 fixture 檔（`overlapping-period-invoice-reconciliation.test.ts`、`partner-fare-invoice-fixture.ts`、`partner-fare-invoice-reconciliation.test.ts`），未修改 `SR-ACCEPT-001.md`。
   - **專用工作區 `/home/lupin/.local/state/development-supervisor/work`（`work_head a9fe501a14bc84e17fd06f0c7728892095e9c16d`）**：未追蹤草稿 `docs/04-uat/system-remediation-20260906/SR-ACCEPT-001.md`（247 行，SHA256 `081d6ca08401535eb1abba2ac5254d7882e5dd9cb644c4a89dcedfe0d47c463e`）經 `diff -u` 比對，已完整內嵌於上方已合併的 296 行版本中（僅多出 `SR-ACCEPT-001-DEV` 補記之前置聲明、唯讀重核與結案邊界表）；兩者並存且前置 107（15 活動 + 88 歸檔有 merge SHA + 4 歸檔 `not_applicable`）與 44 問題映射完整保留。
2. **母卡 `SR-ACCEPT-001` 現況快照（2026-12-17）**：
   - `status`: `todo`、`owner`: `Claude2`、`reviewer`: `Gemini2`、`depends_on`: 20 項現行相依任務完整保留（詳見 `final-acceptance.md` §0）。
   - `required_acceptance`: `full_system_candidate_sha`、`full_system_role_journey_evidence` 兩項皆為**未核實、待補**。
3. **接回位置與交付範圍**：
   - 依 `git show ffbef55066ee3f6a3568df140df697515ee1a726:docs/03-runbooks/project-supervisor-continuation-20261216.md`（C01/C15/C16）新建離線對帳總表 [final-acceptance.md](final-acceptance.md) 與離線單元測試 [final-acceptance-reconciliation.test.ts](../../../tests/unit/system-remediation/sr-accept-001/final-acceptance-reconciliation.test.ts)。
   - **本交付僅完成離線彙整與對帳測試，未代行外部操作，不改原卡或其候選，保留母卡 `SR-ACCEPT-001` 全部 20 項相依與外部 live 驗收義務，不得宣稱母卡外部 live 驗收完成。**
