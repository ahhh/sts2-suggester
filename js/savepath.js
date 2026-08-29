/**
 * Where the game keeps its saves, per platform.
 *
 * A web page cannot open the file picker at a path of its choosing: `startIn`
 * accepts only six well-known folders (documents, desktop, downloads, music,
 * pictures, videos) or a handle the user already granted. That restriction is
 * deliberate — a page that could aim the picker at `~/.ssh` would turn one
 * careless click into a credential leak.
 *
 * So we do the next best thing, which is very nearly as good: detect the OS and
 * hand over the exact path to paste. Both the macOS and Windows file dialogs
 * take a pasted path, so "copy, Cmd+Shift+G, paste" puts the picker exactly
 * where it needs to be.
 *
 * Paths are derived from Godot's `user://` mapping. Slay the Spire 2 sets
 * `use_custom_user_dir`, so there is no `Godot/app_userdata` segment:
 *   Windows  %APPDATA%\SlayTheSpire2          (Roaming, not Local)
 *   macOS    ~/Library/Application Support/SlayTheSpire2
 *   Linux    ~/.local/share/SlayTheSpire2
 * Verified against a real macOS install, whose own log writes
 * `user://steam/<steamid>/profile1/saves/...` under that root.
 */

/** @returns {'mac'|'windows'|'linux'|'unknown'} */
export function detectOs() {
  // userAgentData is the modern signal; userAgent is the fallback that still
  // works everywhere, including the browsers that never shipped the former.
  const hinted = globalThis.navigator?.userAgentData?.platform;
  const raw = `${hinted || ''} ${navigator.platform || ''} ${navigator.userAgent || ''}`.toLowerCase();

  if (/mac|darwin|iphone|ipad/.test(raw)) return 'mac';
  if (/win/.test(raw)) return 'windows';
  if (/linux|x11|cros/.test(raw)) return 'linux';
  return 'unknown';
}

/**
 * The folder to hand the picker, and how to get there.
 *
 * The path stops at the game's root rather than the profile's `saves` folder:
 * the Steam id and profile number differ per player, and `watcher.resolveSavesDir`
 * walks down to the real directory anyway. One path that works for everybody
 * beats a more precise one that needs editing.
 */
export function savePathInfo(os = detectOs()) {
  switch (os) {
    case 'mac':
      return {
        os,
        label: 'macOS',
        // NOT the SlayTheSpire2 root: Chrome refuses `~/Library` and
        // `Application Support` outright ("contains system files"). The block
        // covers those folders themselves, not what is inside them, so the
        // suggested path reaches past it — see `BLOCKED_ANCESTORS`.
        path: '~/Library/Application Support/SlayTheSpire2/steam',
        // Finder's "Go to Folder" understands ~ and accepts a pasted path.
        shortcut: '⇧⌘G',
        hint: 'In the picker press ⇧⌘G, paste, then Enter.',
      };
    case 'windows':
      return {
        os,
        label: 'Windows',
        path: '%APPDATA%\\SlayTheSpire2\\steam',
        // Explorer's address bar expands environment variables.
        shortcut: 'Ctrl+L',
        hint: 'In the picker press Ctrl+L, paste, then Enter.',
      };
    case 'linux':
      return {
        os,
        label: 'Linux',
        path: '~/.local/share/SlayTheSpire2/steam',
        shortcut: 'Ctrl+L',
        hint: 'In the picker press Ctrl+L, paste, then Enter.',
      };
    default:
      return {
        os,
        label: null,
        path: null,
        shortcut: null,
        hint: 'Look for a “SlayTheSpire2” folder in your user data directory.',
      };
  }
}

/**
 * Folders the browser will not hand over, whatever the user picks.
 *
 * Chrome keeps a blocklist of sensitive directories and refuses them with
 * "can't open this folder because it contains system files". `~/Library` and
 * `AppData` are on it. The entries block the named folder itself rather than
 * everything beneath it, which is why pointing *deeper* — at `.../SlayTheSpire2/steam`
 * — succeeds where the parent fails.
 *
 * Used only to explain the failure in words that match what the user just saw.
 */
export const BLOCKED_ANCESTORS = {
  mac: ['~/Library', '~/Library/Application Support'],
  windows: ['%APPDATA%', '%LOCALAPPDATA%'],
  linux: [],
  unknown: [],
};

/**
 * True when a `showDirectoryPicker` rejection is the blocklist talking rather
 * than the user cancelling. Chrome raises SecurityError (older builds used
 * AbortError with a distinctive message), so the message is checked too.
 */
export function isBlockedFolderError(err) {
  if (!err) return false;
  const msg = String(err.message || '').toLowerCase();
  return err.name === 'SecurityError'
    || msg.includes('system files')
    || msg.includes('blocked')
    || msg.includes('not allowed to be accessed');
}

/**
 * Steam's own copy, for the players whose game data lives under the Steam
 * install rather than the user data directory. Shown only as a fallback line,
 * because it is the less common layout.
 */
export function steamPathInfo(os = detectOs()) {
  switch (os) {
    case 'mac':
      return '~/Library/Application Support/Steam/steamapps/common/Slay the Spire 2';
    case 'windows':
      return 'C:\\Program Files (x86)\\Steam\\steamapps\\common\\Slay the Spire 2';
    case 'linux':
      return '~/.steam/steam/steamapps/common/Slay the Spire 2';
    default:
      return null;
  }
}

/**
 * Clipboard write with a fallback for non-secure contexts, where
 * `navigator.clipboard` is undefined. Returns whether the copy landed, so the
 * caller can say "copied" honestly rather than optimistically.
 */
export async function copyText(text) {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch { /* fall through to the legacy path */ }

  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}
