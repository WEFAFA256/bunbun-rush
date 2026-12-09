# Bun Bun Rush — real Run Bun Bun Run + betting UI

The game is the ORIGINAL GameMaker export (runner.js / runner.wasm / runner.data / game.unx).
The betting UI (shell.js + shell.css + the overlay markup in index.html) sits on top of it.
Nothing is re-implemented: physics, ledges, bats, zones and lava are the real game's.

## Run it
Serve this folder over http (e.g. `python3 -m http.server`) and open index.html.

## How the shell talks to the game
game.unx has ONE small patch (tools/bridge.gml, prepended to obj_gameControl Step_0; the game's own code is untouched).
- Game -> shell: `show_debug_message("BB|...")` lines, caught by Module.print in index.html and passed to BBShell.onLine
    BB|ready                  title loaded
    BB|play                   a run is live (game state 3)
    BB|land|<score>|<zone>    bunny landed on ledge <score>; zone 0..5 = Bottom, Purple, Woods(Log), Clouds, Space, Wireframe
    BB|dead|<score>|<zone>    game state 4 (lava / fell)
    BB|ack|<cmd>              command received
- Shell -> game: BBShell.send(cmd) creates an empty-ish file /_savedata/bb_<cmd> via Module.FS_createDataFile;
  the game polls file_exists("bb_<cmd>") every 3 frames, acts, and acks (the shell then deletes the file).
    freeze  -> global.gamePaused = 0 (the game's own time multiplier; positions stop, ambient sprite loops keep animating)
    resume  -> global.gamePaused = 1
    reset   -> gameReset() (+ clears stale zone), used before every new stake after the first

## Game rules the shell relies on (all taken from the decompiled game, not guessed)
- Score = ledge number landed on (can drop if the bunny falls to a lower ledge; the shell tracks the peak).
- Zones change by SEGMENT index, so the score at a zone boundary differs every run. The shell reacts to the zone the game reports.
- Six real zones. The 7th rung ("OPERA 7x") is a design choice in shell.js: OPERA_LEDGES (20) ledges into Wireframe.
- The real game has no collectible stars (they are background art), so there is no star bonus.

## Tuning (top of shell.js)
STAKES, START_BALANCE, CP_SECONDS (checkpoint countdown), DEATH_DELAY_MS, OPERA_LEDGES, LEVELS (names / multipliers).

## Re-applying the patch to a fresh export (tools/)
1. Get UndertaleModTool CLI (UTMT_CLI_*-Ubuntu.zip from github.com/UnderminersTeam/UndertaleModTool/releases).
2. BB_BRIDGE_GML=tools/bridge.gml ./UndertaleModCli load game.unx --scripts tools/bb_patch.csx -o game.patched.unx -f
   (test build: also set BB_TEST_DETECT=tools/test_detect.gml BB_TEST_ACT=tools/test_act.gml to add bb_tier1..5 / bb_bump commands)
3. Replace game.unx and update its md5 in runner.json ("manifestFilesMD5", the 5th entry).
