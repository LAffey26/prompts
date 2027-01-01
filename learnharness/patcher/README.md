# LearnHarness Unified Patcher (Codex CLI + iCloud Sync · Windows & macOS)

Единая утилита для автоматического патчинга **LearnHarness** на **Windows** и **macOS**. За один запуск накатывает сразу два модуля:

1. **Codex CLI (`lh-cli.mjs` + `lh-codex.mjs`)** — стриминг ответа по словам, несколько `toolCalls` за ход, работа через профиль оболочки (AI Unlocker на Windows / login-shell на macOS) и авто-перезапуск демона при обрыве прокси.
2. **Автосинхронизация iCloud Drive (`lh-icloud-sync.mjs`)** — при запуске LearnHarness автоматически подтягивает свежие `chats/`, `graph/`, `settings.json` и плагин `anki-sync` из `iCloudDrive/LearnHarness-Sync/` (с локальным бэкапом перед заменой), а во время работы и при закрытии отправляет изменения обратно в iCloud.

## Как пользоваться

### На Windows
1. Закрой LearnHarness.
2. Запусти двойным кликом **`LearnHarness-Codex-Patcher.cmd`** и выбери пункт **1**.

### На macOS
1. Закрой LearnHarness.
2. Открой папку патчера в Finder (в iCloud Drive -> `LearnHarness-Patcher`) и запусти **`LearnHarness-Patcher-Mac.command`** (если macOS попросит права на выполнение, один раз в Терминале выполни `chmod +x LearnHarness-Patcher-Mac.command` или запусти `bash LearnHarness-Patcher-Mac.command`).
3. Выбери пункт **1**.

### Команды из терминала (Windows и macOS)
- Проверить статус: `--status`
- Пропатчить (с автоматическим бэкапом): `--patch`
- Тестовый прогон без изменений: `--patch --dry-run`
- Откатить последний патч: `--restore`

## Пути синхронизации iCloud Drive
- **Windows:** `C:\icloud drive\iCloudDrive\LearnHarness-Sync` (запасной: `%USERPROFILE%\iCloudDrive\LearnHarness-Sync`)
- **macOS:** `~/Library/Mobile Documents/com~apple~CloudDocs/LearnHarness-Sync`

Оба пути ведут в **одну и ту же папку iCloud Drive**. Старайся не держать LearnHarness открытым одновременно на Mac и Windows — закрыл на одном устройстве, дождался пары секунд синка iCloud, открыл на другом.
