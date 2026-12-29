# Find in conversation for Pi Roam

In Coding, use the magnifying glass next to the tab bar’s **+** (**Find in conversation**). It follows the conversation shown by that tab, including subagent conversations. Type a word or phrase to see matching snippets, then select a result to jump to the exact message. The top-left global search is unchanged.

This is a patch to Pi Roam’s built-in plugins, not a separately installable plugin. It reuses Pi Roam's full-text index with a server-side session and conversation filter before ranking/limiting results, and retains the original Read checks. It does not scan the visible page, create a second index, or alter stored data. It covers the text already indexed by Pi Roam (committed user and assistant messages, not tool output; inherited branch messages remain indexed in the conversation where they were originally sent).

## Local release (Pi Roam 1.12.0, build 202612251826)

```sh
./roam-search status
./roam-search test
./roam-search stage
pi-roam restart       # when no sessions are in the middle of work
```

Release builds don't watch their built-in plugin files, so **Apply** won't load the patch; it takes effect on restart. Staging and undoing affect the source files on disk and do not restart Pi Roam. Undo with `./roam-search undo`, then restart if the patch is already running. A Pi Roam upgrade replaces the patched build; review and retest the patch for new builds rather than force-applying it.

Tests use a copy of the built-ins, a temporary server, and Chromium; they never use the live Pi or its data. They verify pre-limit scoping across sessions and conversations, unchanged global search, Read permissions, opening search from the desktop and phone tab bars, and jumping to a result that was not rendered in the transcript. For index tests only, run `PI_ROAM_BROWSER_TESTS=0 ./roam-search test`.

For a Pi Roam source checkout with the same plugin sources, the patch paths are relative to the Pi Roam package (`apps/roam`), e.g. `git apply --check --directory=apps/roam /path/to/conversation-search.patch` from the upstream repo root.

## License

`conversation-search.patch` contains parts of [Pi Roam](https://github.com/earendil-works/pi), under the MIT license (see `LICENSE-pi`).
