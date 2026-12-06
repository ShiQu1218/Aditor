# Aditor 更新日誌

## v0.4.10

### 修正

- **遊戲開始後才開啟 OBS 也會自動接上錄影**：使用 OBS 錄影且未開啟「改用內建錄影器」時，若遊戲開始的當下 OBS 還沒開，先前整場只會執行即時偵測。現在會在背景持續嘗試連線，OBS 開啟後自動接上：整段錄影模式會錄下剩餘的遊戲過程，逐局模式從下一局開始錄。密碼錯誤時不會重試。
- **防毒程式短暫鎖住檔案不再讓錄影收尾失敗**：錄影收尾刪除暫存檔時，若防毒或索引程式剛好開著檔案，先前會回報收尾失敗並停止自動錄影；現在會稍候重試。
- **無法匯入的 OBS 逐局影片不再讓每一局都收尾失敗**：OBS 影片已被刪除、位於網路路徑，或是媒體庫不支援的格式（`.flv`、`.ts`、`.m3u8`）時，現在會跳過這一局並提示一次，其他局照常加入媒體庫，也不再停止自動錄影或每次開啟都復原失敗。
- **遊戲吃滿 CPU 時偵測遊戲不再逾時**：偵測遊戲用的錄影程序改用一般優先權，只有實際錄影時才降低優先權讓給遊戲。
- **選用的麥克風或音訊裝置已停用或拔除時，改為提示找不到裝置**：先前誤報為擷取意外停止。錄影照常進行，該音源為靜音。

### 錯誤回報改善

- 錄影收尾、復原、剪檔失敗的錯誤回報會附上原因代碼，方便追查。
- 媒體庫儲存失敗會回報具體原因（儲存被停用或寫入失敗）。

### 已知限制

- Windows 執行檔未進行程式碼簽章。

### 更新方式

- **0.2.2 至 0.4.9 安裝版**可透過自動更新升級。
- **0.2.0／0.2.1 安裝版**請手動下載並執行 `Aditor-Setup-0.4.10.exe`。
- **免安裝版**請下載 `Aditor-0.4.10-Portable.exe` 手動更新。

## v0.4.9

### 修正

- **防毒或索引程式鎖檔不再讓已存好的錄影失敗**：錄影輸出並加入媒體庫後，刪除工作資料夾時若有片段被鎖住，先前會回報收尾失敗、封鎖自動錄影，之後每次開啟都顯示「錄影索引遺失」。現在清理失敗只記錄下來，下次開啟時再完成刪除。
- **舊版留下的半刪除工作資料夾不再讓每次開啟都復原失敗**：0.4.8 以前的版本刪除到一半留下的殘檔（已無法剪出影片）現在會直接清除。
- **「影片」資料夾無法解析時不再無法啟動**：Windows 找不到「影片」資料夾時，Aditor 先前會停在背景、沒有視窗；現在改用使用者目錄下的 `Videos`。
- **啟動失敗會顯示錯誤並結束**：初始化失敗時會顯示錯誤訊息並關閉，不再留下看不見的程序。
- **冷開機時錄影程序不再逾時**：錄影程序剛啟動的第一個指令最多等待 30 秒，低階電腦剛開機時不再因載入較慢而偵測不到遊戲。
- **螢幕擷取（DDA）無法使用時自動改用視窗擷取**：顯示驅動不支援 DDA（例如桌面影像放在系統記憶體）時，先前會一直重試到停止錄影；現在會改用視窗擷取（WGC）。
- **遊戲換到另一張顯示卡的螢幕時不再中斷報錯**：雙顯示卡筆電上，遊戲視窗移到另一張顯示卡驅動的螢幕時，會在新顯示卡上自動重新開始擷取，不再顯示錄影失敗或「錄影程序停止失敗」。
- **捨棄未擷取到畫面的 OBS 工作不再封鎖錄影**：檔案暫時被鎖住時改為下次開啟再刪除。

### 錯誤回報改善

- 只有正式版會傳送錯誤回報；自行建置或分支版本不再回報。
- 會自動處理的 DDA 狀況（改用視窗擷取、換顯示卡重啟）不再回報為錯誤。

### 已知限制

- Windows 執行檔未進行程式碼簽章。

### 更新方式

- **0.2.2 至 0.4.8 安裝版**可透過自動更新升級。
- **0.2.0／0.2.1 安裝版**請手動下載並執行 `Aditor-Setup-0.4.9.exe`。
- **免安裝版**請下載 `Aditor-0.4.9-Portable.exe` 手動更新。

## v0.4.8

### 修正

- **遊戲偵測不再反覆啟動 `tasklist`**：先前沒開遊戲時，每 3 秒會為每款遊戲各啟動一次 `tasklist`（約每小時 2400 個程序），部分電腦因此出現 `0xC0000142`（DLL 初始化失敗）而無法偵測遊戲。現在改由常駐的錄影程序直接列出程序（每次約 4 毫秒），錄影程序無法使用時才改回 `tasklist`。
- **錄影程序啟動失敗會自動重試**：錄影程序啟動時遇到 `0xC0000142`，會在 0.5 秒後重新啟動一次，不再讓設定頁讀不到編碼器或讓錄影無法開始。
- **毀損的錄影也能完成分析**：大部分畫面無法解碼的錄影，先前分析會直接失敗；現在會用可解碼的畫面完成分析。
- **麥克風恢復後再次中斷會再提示**：麥克風中斷並恢復後若又中斷，會再次顯示提示。
- **沒有聚焦元件時按鍵不再出錯**：畫面上沒有任何元件取得焦點時，每次按鍵都會拋出錯誤。

### 錯誤回報改善

- 麥克風開啟失敗時，不再於 5 秒後重複回報一次「擷取停止」。
- 偶發一次的遊戲偵測失敗不再回報，連續失敗 3 次才回報。
- 錄影服務失敗的回報保留系統呼叫名稱（例如 `lstat`），方便定位原因。

### 已知限制

- Windows 執行檔未進行程式碼簽章。

### 更新方式

- **0.2.2 至 0.4.7 安裝版**可透過自動更新升級。
- **0.2.0／0.2.1 安裝版**請手動下載並執行 `Aditor-Setup-0.4.8.exe`。
- **免安裝版**請下載 `Aditor-0.4.8-Portable.exe` 手動更新。

## v0.4.7

### 修正

- **分析引擎啟動失敗會自動重試**：部分電腦啟動分析引擎時會出現 `0xC0000142`（DLL 初始化失敗），先前排入的分析會直接失敗。現在會在 0.5 秒後重試啟動一次，排隊中的分析照常進行。
- **遊戲偵測更穩定**：`tasklist` 查詢遇到 `0xC0000142`（DLL 初始化失敗）或被外部終止（`0x40010004`）時，會在 0.5 秒後重試一次。
- **音訊裝置開啟較慢時不再無法錄影**：麥克風或輸出裝置開啟超過 5 秒時，先前整場錄影會失敗；現在會先錄靜音並在背景持續開啟裝置，與裝置開啟失敗時的處理一致。
- **睡眠或待命後錄影不再中斷**：錄影中電腦睡眠或進入新式待命超過一分鐘，喚醒後會因音訊時間跳躍而讓錄影失敗；現在會以靜音補齊這段時間。
- **防毒或索引程式鎖檔不再讓收尾失敗**：刪除錄影工作資料夾時遇到暫時鎖住的檔案會重試（包含捨棄未擷取到畫面的 OBS 工作），不再回報收尾失敗並封鎖錄影。
- **安裝檔案損毀時不再一直重試錄影**：缺少內建 Apex 範本時改為提示重新安裝並停止重試。
- **匯入資料夾略過錄影工作檔**：匯入資料夾時與監看資料夾相同，略過 `.sessions` 工作資料夾與 `.part`／`.partial` 未完成輸出。
- **大量匯入更快**：重新匯入大量影片時不再逐筆掃描媒體庫（先前重新匯入 5000 筆約需 7 秒）。
- **存檔遇到暫時鎖檔會重試**：分析快取與設定檔的取代遇到 Windows 暫時鎖檔（EPERM／EACCES／EBUSY）時會重試。

### 錯誤回報改善

- Windows 登出或關機途中啟動的 ffmpeg 失敗不再回報為解碼錯誤。

### 已知限制

- 尚未在實機驗證：音訊裝置開啟緩慢、錄影中睡眠喚醒的情境。
- Windows 執行檔未進行程式碼簽章。

### 更新方式

- **0.2.2 至 0.4.6 安裝版**可透過自動更新升級。
- **0.2.0／0.2.1 安裝版**請手動下載並執行 `Aditor-Setup-0.4.7.exe`。
- **免安裝版**請下載 `Aditor-0.4.7-Portable.exe` 手動更新。

## v0.4.6

### 修正

- **VALORANT 分局檔改以正確遊戲分析**：將一支含多場對戰的影片「分局」後，切出的檔不再一律標為 Apex，而是沿用原影片的遊戲；同時保留遊戲與畫面比例標籤，4:3 等非 16:9 的 VALORANT 分局檔不再被當成 16:9 分析。
- **無法錄影的混合顯示卡筆電可改用視窗擷取**：部分混合 GPU 筆電的螢幕擷取（DDA）回報不支援（`0x887A0004`），而 Windows 10 的自動擷取一律選擇 DDA，導致完全無法錄影。現在遇到此錯誤會對同一遊戲程序改用視窗擷取（WGC）重試一次並提示使用者。
- **錄影不再因空的第一段卡住**：錄影器等待第一個影格逾時後，只留下空的第一段的工作現在會直接丟棄，不再回報收尾失敗、封鎖錄影直到重新啟動，也不會讓下次啟動的補收尾一直失敗。
- **遊戲重新啟動時改為等待新視窗**：視窗擷取開始的瞬間若遊戲視窗已被關閉，現在會等待遊戲的新視窗，不再當成擷取失敗。
- **遊戲偵測不再失敗**：遊戲行程查詢改為一次只執行一個 `tasklist`；先前同時執行多個時，部分電腦會出現 `0xC0000142`（DLL 初始化失敗）而無法偵測遊戲。
- **防毒或同步程式短暫鎖檔不再中斷逐局剪檔**：錄影工作的狀態檔被暫時鎖住時，會短暫重試（約 1.5 秒）後再放棄。
- **在檔案總管刪除的錄影可重新產生**：已收尾的影片若在程式外被刪除（檔案總管、防毒），只要錄影段落還在，下次啟動會重新剪出，不再每次啟動都補收尾失敗。
- **持續交戰畫面不再切斷對局**：Apex 對局切分時，畫面上仍有小地圖與血條等交戰介面就不會誤判為開場畫面，避免把一場對局切成兩段。
- **網路路徑影片不再匯入後無法儲存**：`\\伺服器\共用資料夾` 這類網路路徑的影片與監看資料夾現在會在匯入時就被拒絕；先前可以匯入與分析，但編輯內容、重新分析與匯出都會失敗。請改用對應的磁碟代號。
- **存檔更可靠**：分析快取與設定檔改為寫入完整並同步到磁碟後才取代舊檔（與媒體庫、專案相同），避免存檔後立刻斷電或磁碟已滿時留下空白或不完整的檔案。
- **移除影片時一併清除代理檔與縮圖**：先前從媒體庫移除的影片，其預覽用代理檔與縮圖會一直留在應用程式資料夾。分析快取仍刻意保留，因為其中包含編輯內容。
- **清除中斷的匯出暫存檔**：合併匯出中途當機或被強制結束時留在匯出資料夾的 `.aditor-seg-*` 中間檔，會在下次匯出開始時清除。

### 錯誤回報改善

- 已不存在的麥克風或輸出裝置改歸類為「找不到音訊裝置」，不再回報為「音訊來源意外停止」。
- 影片解碼完全失敗時附帶 ffmpeg 的結束代碼。
- 硬體編碼送出或接收失敗時保留 FFmpeg 的錯誤原因（僅限可列印 ASCII、最多 200 字元，不含路徑）。
- OBS WebSocket 連線失敗時保留關閉代碼，可區分驗證失敗與無法連線。
- 錄影服務失敗附帶失敗的系統呼叫名稱（不含路徑）。

### 已知限制

- 尚未驗證：以真實 VALORANT 多場錄影實際分局、1440p／超寬螢幕錄影的分析準確度、遊戲 FPS 影響。
- Windows 執行檔未進行程式碼簽章。

### 更新方式

- **0.2.2 至 0.4.5 安裝版**可透過自動更新升級。
- **0.2.0／0.2.1 安裝版**請手動下載並執行 `Aditor-Setup-0.4.6.exe`。
- **免安裝版**請下載 `Aditor-0.4.6-Portable.exe` 手動更新。

## v0.4.5

### 新增與改善

- **分析引擎影像運算加速**：縮放、HSV、白色遮罩與長核形態學運算改為位元層級等價的更快實作。非 16:9 來源的縮放（1080p 縮至 720p）由 146.6 毫秒降至 13.0 毫秒（11.3 倍）；480×118 白色遮罩由 550 微秒降至 72 微秒（7.7 倍）；長核形態學由 11.0 毫秒降至 4.9 毫秒（2.3 倍）。1080p 即時偵測每影格約快 3%（16.19 → 15.67 毫秒）。
- **觀戰畫面與分析前置加速**：
  - 觀戰影格不再執行會被丟棄的 Mixtape 偵測並預先準備樣板，觀戰影格偵測由 21.99 毫秒降至 5.26 毫秒（4.2 倍），一般影格約快 4.7%。
  - 平行分析的分段改為平衡「實際解碼長度」：226 秒影片最長解碼段由 88.5 秒降至 80.6 秒（−9%），整體分析中位數 22.18 → 21.66 秒。
  - 未帶遊戲標籤的影片（匯入檔）其遊戲與畫面比例取樣改在同一解碼視窗內完成：前置階段由 4.38 秒降至 3.64 秒（−17%），整體分析 14.86 → 14.17 秒（−4.7%）。取樣影格逐位元相同，分析結果與修改前一致。
- **錄影器喚醒次數降低**：音訊混音迴圈由每秒 271 次喚醒降至 98 次，WGC 管理迴圈由每秒 9.0 次降至 0.99 次，讓筆電在錄影時 CPU 更容易進入深層閒置。
- **遊戲偵測更省電**：遊戲未執行時改為針對各遊戲的篩選查詢（約 31 毫秒），不再每 3 秒列出全部行程（約 500 毫秒 CPU，約佔單一核心 16.7%）；遊戲執行中以輕量存活檢查取代，並每 30 秒完整比對一次以防範 PID 重用。
- **匯入與編輯器儲存加速**：內容未變的資料庫更新不再重寫並同步整份資料庫，也不再廣播更新。500 筆資料庫中，500 次未變更狀態更新由 1,350.6 毫秒降至 281.2 毫秒，100 次未變更精華更新由 206.6 毫秒降至 9.6 毫秒。

### 修正

- **錄影啟動不再執行編碼器探測**：錄影啟動時不再對每張 GPU 的每個編碼器做試編碼與音訊裝置列舉。先前在負載高的 Intel Arc 機器上，該探測會於 30 秒期限內在不同階段逾時，導致錄影重試持續失敗。
- **監看失敗後可自動恢復**：資料夾監看器失敗後會重新建立；Studio 相關 Hook 補齊遺漏的相依項目，避免使用過時狀態。
- **錯誤回報涵蓋已攔截的錄影服務失敗**：已被攔截處理的錄影服務失敗現在也會回報，協助診斷。

### 已知限制

- 效能數據來自本機基準測試（AMD Ryzen 7 7700 與負載不一的開發機），不代表所有硬體；分析整體加速幅度僅約 2% 至 5%。
- 遊戲行程查詢改為快取後，若 PID 被重用且查詢持續成功，「遊戲結束」的判定最多可能延遲約 30 秒外加一次防抖間隔。
- 尚未驗證：1440p／超寬螢幕錄影的分析準確度、21:9／4:3 匯入影片的比例偵測、60 秒硬體錄影量測與遊戲 FPS 影響。
- Windows 執行檔未進行程式碼簽章。

### 更新方式

- **0.2.2 至 0.4.4 安裝版**可透過自動更新升級。
- **0.2.0／0.2.1 安裝版**請手動下載並執行 `Aditor-Setup-0.4.5.exe`。
- **免安裝版**請下載 `Aditor-0.4.5-Portable.exe` 手動更新。

## v0.4.4

### 新增與改善

- 啟用錯誤回報時，於本機應用程式資料夾產生隨機 UUID v4 安裝識別碼（`user.id`），用於統計各問題影響的安裝數量（不衍生自硬體、帳號或路徑，仍不收集 IP；未啟用時不建立，關閉錯誤回報時立即刪除；既有已啟用者亦可隨時於「設定」關閉以刪除）。
- 分析引擎、錄影器或即時辨識執行檔缺失或無法啟動時，顯示多語系說明提示並保留安全的系統錯誤碼（`spawn_errno`）。
- 改善錯誤回報分組與診斷：以穩定英文分類歸併子程序錯誤、區分音訊配置錯誤與時間戳缺口、忽略外部強制終止（`0x40010004`、`0xC000013A`），並於解碼失敗、錄影索引讀寫失敗與即時引擎異常結束時附帶去識別化診斷摘要。

### 修正

- 修正追補固定影格率（CFR）影格時未先排空音訊佇列，導致已排隊音訊被靜音覆蓋的問題。
- 改善錄影暫時卡頓後的恢復能力：超過 2 秒的視訊缺口改以稀疏補幀降級、超過 5 秒的音訊缺口改以每次最多 0.5 秒分批補齊靜音；封裝佇列等待上限提高至 10 秒並加上 64 MiB 記憶體上限；編碼連續 5 秒無輸出時發送單次警告，滿 60 秒才判定失敗。
- 音訊裝置開啟失敗或錄影中途失效時，保留時間軸並以靜音填補，同時每秒自動重試原裝置。

### 更新方式

- **0.2.2 至 0.4.3 安裝版**可透過應用程式內的自動更新下載並安裝。
- **0.2.0／0.2.1 安裝版**請手動下載並執行 `Aditor-Setup-0.4.4.exe`。
- **免安裝版**請下載 `Aditor-0.4.4-Portable.exe`。

## v0.4.3

### 新增與改善

- 新增錄影擷取方式的遊戲 FPS 影響標示，協助選擇擷取方式。

### 修正

- 修正錄影啟動與執行期間的音訊遺失：保留麥克風音訊、回報擷取中斷，並在混音器延遲啟動時保留 AAC 仍可接收的音訊。
- 修正多聲道音訊轉成立體聲時，後方與側邊環繞聲道遭丟棄的問題。
- 修正靜音後音訊時間戳、DDA 擷取可見性計時，以及 Riot Client 斷線時誤刪錄影分段的問題。
- 修正遊戲視窗結束時 Hook 擷取的等待行為，以及缺少引擎或錄影器執行檔時重複回報錯誤的問題。

### 更新方式

- 安裝版可透過應用程式內的更新功能下載並安裝。
- 免安裝版請下載 `Aditor-0.4.3-Portable.exe`。

---

# Aditor Changelog

## v0.4.4

### Improvements

- Send a random UUID v4 install ID (`user.id`) stored in the local app data directory when error reporting is enabled so issues show how many installs they affect (not derived from hardware, account or path data, IP addresses are still never collected, never created while disabled, and deleted immediately on opt-out; existing opted-in users can disable error reporting in Settings at any time to delete it).
- Show localized guidance and preserve a safe `spawn_errno` when the analysis engine, recorder or live-detection executable is missing or cannot start.
- Improve telemetry grouping and diagnostics: group child faults by stable English categories, separate audio allocation errors from timestamp gaps, ignore external termination exits (`0x40010004`, `0xC000013A`), and include redacted `stderr` tails or distinct messages for decode, recording-index and live-engine faults.

### Fixes

- Drain queued audio between CFR catch-up frames so queued audio is not overwritten with silence during catch-up.
- Recover bounded recordings after temporary stalls: degrade video gaps over 2 seconds to sparse catch-up frames, fill audio gaps over 5 seconds in 0.5-second chunks, raise the mux queue full timeout to 10 seconds with 64 MiB payload caps, and warn once after 5 seconds of encoder stall before failing at 60 seconds.
- Preserve the audio timeline with silence and retry the audio source every second when an audio device fails to open or drops out during recording.

### Updating

- **0.2.2 through 0.4.3 installs** can download and install this update from within the app.
- **0.2.0/0.2.1 installs** need to download and run `Aditor-Setup-0.4.4.exe` manually.
- **Portable builds**: download `Aditor-0.4.4-Portable.exe`.

## v0.4.3

### Improvements

- Show the measured game FPS impact of recording capture methods to help users choose a method.

### Fixes

- Prevent audio loss during recording startup and capture interruptions; preserve microphone audio, report capture failures, and retain startup audio that AAC can still accept when mixing starts late.
- Preserve rear and side surround channels when downmixing multichannel audio to stereo.
- Fix audio timestamps after silence, DDA capture visibility timing, and accidental deletion of recording segments after a Riot Client disconnect.
- Improve Hook capture shutdown when the game window closes and avoid duplicate error reports when the engine or recorder executable is missing.

### Updating

- Installed builds can download and install this update from within the app.
- For the portable build, download `Aditor-0.4.3-Portable.exe`.
