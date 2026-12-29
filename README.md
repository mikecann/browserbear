# BrowserBear

Lets your local AI agents use your real Chrome: your profiles, your sign-ins, the tabs
you already have open. Any agent that can run a command can use it (Claude, Codex,
anything else), and Threadbear will give its threads BrowserBear tools of their own.

It's early: macOS and Chrome only, tested on Chrome 156, plus the agents' own browser on
Linux machines with no screen (see [On Linux](#on-linux)). It was called Paws until 30 Oct 2026.

## Why

The agents' own browser tools kept letting us down: picking the wrong Chrome profile
or Google account, dropping the connection, clicks timing out, and secrets having to be
smuggled out through the clipboard. BrowserBear keeps the agent in the profile you named and
the tab you pointed at, and keeps everything on your Mac.

## How it fits together

```
browserbear CLI (or Threadbear)
  → BrowserBear service, one per Mac, on a Unix socket in ~/Library/Application Support/BrowserBear
  → native host, one per Chrome profile, started by Chrome
  → the BrowserBear extension in that profile (a thin pipe to chrome.debugger)
  → the tab
```

- Profiles are named the way Chrome names them ("Work"), or by email or folder,
  never by a number that changes between connects. It has to be the whole thing (in
  any case): part of a name gets you the candidates back rather than a guess, and
  `open` prints the profile it used. Names and folders come from
  Chrome's `Local State` file; where macOS blocks that, the email and the names in
  Chrome's Profiles menu ("Michael (convex.dev)") still work, and
  `browserbear profiles` lists the menu's profiles too.
- A profile with no Chrome window open has no extension running, so it isn't
  connected. One profile can be the main one, the one you keep open: set it with
  `browserbear main-profile <email>` (it's kept in `main-profile` in BrowserBear's folder,
  and `none` unsets it). Then ask for that, or any profile that's connected, and it works.
  If the main one has no window, BrowserBear opens one (by email with Chrome's
  `--profile-email`, or by name from the Profiles menu, which needs Accessibility),
  waits for it to connect and carries on. It won't pop up any other profile's window by
  itself, as several profiles' windows at once are confusing: an agent gets an error
  telling it to use the main profile, or hand you the page to sign in there. Only for a
  login that truly works nowhere else (Convex's Slack, which Okta signs out of a personal
  profile) does it add `--open-profile`, which opens that profile as before.
  `browserbear profiles` marks the main one.
- Snapshots list headings and things you can click or type in, with refs (`e12`) that
  stay on the same element. After the first look you get only what changed, so most
  steps cost a few hundred tokens rather than 15k.
- Some apps build their controls from plain `<div>`, `<p>` and `<a>` with no href and
  a script listening for clicks (Zoho Campaigns' campaign cards, sender menus and icon
  links). Snapshots list those as `clickable`, named by their text or title: the
  innermost one, and never one that holds a real control, so a React root listening
  for every click doesn't swallow the page. Chrome's DOM snapshot says which elements
  have a click listener, and `cursor: pointer` catches the ones a page handles from the
  document. `click` and `hover` also take `--text` or `--css` (with `--nth` when several
  match, which is otherwise an error listing them) for anything a snapshot can't name.
  That's a real click at the element's centre after moving the pointer onto it, and
  only something on top can be picked, so a dialog's "Delete" wins over the row's behind
  it. A match that's hidden until hovered (a card's "Create New") is shown by hovering
  the nearest thing around it that's drawn. Options that only show once something is
  clicked (Zoho's "Import/Upload HTML" card) take `--reveal "<its text>"`, which clicks
  that first, unless they're showing already, since a second click could shut them.
- Everything that changes a page answers with that diff, so there's no separate look.
- The extension detaches from a tab 30 s after its last command, unless a dialog in it
  is still waiting for an answer, so Chrome's "started debugging this browser" bar
  doesn't hang around.
- All the page logic is in the service; the extension rarely needs to change. The
  service restarts itself within a couple of seconds of its code changing (once nothing
  is in flight), so there's nothing to kill after an edit. Refs don't survive that: snap
  again.
- A click, key or submit that starts a navigation waits for the next page before it
  answers, and `read` waits for a page with a body. A button that seems to have done
  nothing gets a few seconds more before that's reported, and a tab that closes itself
  (a sign-in popup finishing) is reported as that, not as a failure or "(no change)".
- `open` starts the tab on about:blank, as a tab you open starts on the New Tab page,
  so the page can't `window.close()` it: Chrome allows that for a tab with one page in
  its history, and Zoho Campaigns' Save closed agents' tabs that way. A tab id lasts
  until Chrome quits, so ids survive the service or extension reconnecting (a command
  waits up to 10 s for its profile to come back). A tab that has gone is reported with
  why: closed with `close`, with its window, by the user or its page, or lost when
  Chrome quit or crashed, along with any tab now open on the same page.
- Two BrowserBear extensions in one Chrome profile (the Web Store's and an unpacked
  one) both answer for its tabs, each with its own idea of which are agents'. `profiles`
  names the pair so the older one can be removed, and `--profile <email>` opens new
  tabs with the newer one. An attach that finds another debugger on the tab says so,
  rather than taking it for its own.
- The unpacked extension is called "BrowserBear (unpacked)", the Web Store's "BrowserBear".
  Chrome's "started debugging this browser" bar can't show twice with the same words, so
  two copies named the same (the Web Store's in one profile, unpacked in the others)
  cut each other off: while one is debugging a tab, every read in the other's profiles
  fails with canceled_by_user. Such a cut-off names the other copy, and `profiles` lists
  copies that clash. The bar can't show on the New Tab page either: a window of yours
  with chrome://newtab/ as its tab in front cuts BrowserBear off the same way, and the
  error names that window (by its other tabs) so you can switch it to another tab.
- `type` into a code split across one-character boxes fills the row one character per
  box, leaving out spaces and dashes, and reads it back.
- `type` reads the field back. If inserted text changed nothing after a couple of
  seconds it uses real key presses, as a masked amount field needs, and if the field
  still hasn't changed, doesn't end up with the text in it, has it in twice, or has
  anything the page added beyond formatting (spaces, thousands commas, dashes between
  digits) or a typed character lost or moved (a sign, a decimal point or comma), that's
  an error, before any `--submit`. An empty field whose page changed the inserted text
  (eToro's SWIFT box put its own "AU" in front) is cleared and gets real keys instead. With `-`, it won't fall back to keys once focus has
  left the field. A rich editor's text is printed, since the snapshot doesn't show it.
  A ref that's a checkbox, button or other input with no text is refused before it's
  focused or clicked, and so is focus on one of those, before any `--submit`.
- `type --replace` puts the text in over a selection as one edit, since a controlled
  field can restore its old value the moment it's emptied. It then reads the field back
  and fails, before any `--submit`, unless it holds that text, give or take spaces,
  commas and dashes. Inserted text the page changed gets real keys, as with `type`.
- Chrome won't let a debugger into a tab holding another extension's frame (a password
  manager's inline menu), so the extension blanks those frames and gets back in. That
  needs the `scripting` permission. It has to scan the page's DOM to find them, shadow
  roots included: `webNavigation.getAllFrames` doesn't list other extensions' frames, and
  `chrome.dom.openOrClosedShadowRoot` throws on non-HTML elements like `<svg>`, so call
  it on HTML elements only. A frame can also say `about:blank` and then send itself to
  its extension's page (1Password's sign-on frame), so an iframe that says blank but
  whose document is shut to us counts too. Only in a tab the agent is working in (its
  own in BrowserBear's window, or one lent with `claim`): in one handed to the user, or
  theirs, the frame may be a prompt they're answering. On 2 Dec 2026 Stripe's "Create
  key" asked for a passkey in Mike's handed tab and waited on a prompt nobody could see
  until the page was reloaded. Another extension's frame cut the debugger off seconds
  after the click, so most likely 1Password's passkey prompt came up and the agent's
  next look blanked it (not seen directly). There the command now fails and says why
  instead, and when the extension does clear one, the agent is told, since a prompt
  its own click brought up may have gone with it. Extensions older than 0.3.16 ignore
  the service's word, so debugger commands on a tab handed to the user are refused in
  those profiles unless they're given `--user-tab`. Chrome's debugger itself doesn't hide its passkey sheet: attached, with
  `Page.enable` and focus emulation on and the click sent through `Input`, Chrome 158
  still showed "Use a saved passkey".
- Cross-origin iframes (Google payments, Stripe, reCAPTCHA) run in their own process,
  out of reach of the tab's debugger session. The extension and the agents' browser
  attach to each one as a child session (`Target.setAutoAttach`), and the service
  numbers its controls with the page's, under a `[frame <host>]` line where the iframe
  is. `read` adds each frame's text, and `type -` follows focus into one. `--text` and
  `--css` look in the page first, then in its drawn iframes when the page has nothing
  drawn that matches (Google Drive's share dialog is a frame), and say which frame they
  found it in, or which frames they looked in when nothing matched. Clicks go to
  the frame's own session at its own coordinates: sent to the tab, Chrome sometimes
  still had the frame where it was before a scroll and gave the click to the page.
- `key Shift+Enter` adds a line break in rich editors, and `type` keeps the newlines in
  its text. Neither sends a Discord message; only `Enter` or `--submit` do.
- `type` into a field that's hidden (no width or height)
  uses real key presses. That's a canvas app's stand-in for the keyboard: Google Sheets
  only starts editing a cell on a keydown, which inserted text hasn't got, so the text
  sat in its hidden cell editor and Enter left the cell empty.

## Which browser agents use

To start with, a browser of their own, signed out and out of sight (below): `open`, `tabs`
and `claim` with no `--profile` go there, and your own Chrome profiles are used only when
a command names one with `--profile`. That needs no extension.

To let agents use the Chrome profile you keep open, with your sign-ins, add the extension
to it and run `browserbear main-profile <its email>`. Agents then name the profile they
want each time (a command with none uses the one that's connected, or says which there are
if it's several), what needs you is handed to you there, and BrowserBear opens it if it's
closed. `browserbear main-profile` says which it is.

## The agents' own browser

`--profile agent` works in a browser of the agents' own instead of one of your
profiles, with no extension (`agent/agent-host.mjs`, started when it's first asked for).
It's [Helium](https://helium.computer) if it's installed, else Google Chrome
(`BROWSERBEAR_AGENT_APP=/path/to/Some.app` picks another), with its own folder
(`agent/helium-profile` in BrowserBear's folder, or `agent/chrome-profile` for Google Chrome; a Google Chrome left on its port is closed first) and a debugging port on this Mac only.
It stands in for the extension, so every command above works there.

It runs with no window and no Dock icon, so there's no second browser on your screen
(Chrome's `--headless=new`, started as the app's own program). Sites treat it as they do
one with a window: most of those that refused it only did so because it called itself
"HeadlessChrome", or because `navigator.webdriver` was true, as it is with a debugging
port of 0. So it gives the name it has with a window, which a throwaway copy is asked for
once per version, and uses a fixed port (28 Dec 2026: 18 of 20 everyday sites loaded from
home, against 12 as it ships). `show`, `handoff` and `focus` refuse its pages, as there's
nothing to bring forward, and say what to do instead. Clicks, screenshots and stills work
as they are. `agent/tabs.json` has `windowless: true` on each page.

`browserbear agent-window on` gives it real windows, for a site that won't work without.
Each page then has a window of its own, opened behind yours without taking the focus, and
agents keep working in it while it's covered. The switch is a file (`agent-window` in
BrowserBear's folder; `BROWSERBEAR_AGENT_WINDOW=1` or `0` overrides it), and the browser
changes over when an agent next opens a page with none open, or straight away with
`browserbear reload --profile agent`. A running one that doesn't match, or that was
updated on disk underneath, is asked to quit when its host starts. It gets to finish
writing its profile before the new one opens the same folder, and the pages it had are
loaded again under the same tab ids. What was typed in them, and sign-ins a site keeps
only until the browser quits, are lost.

You're never sent there to do something if you have BrowserBear in your main profile
(`browserbear main-profile`), as being handed a page in a second browser is confusing.
`handoff` refuses a page in the agents' browser and tells the agent to open it in your own
Chrome, where you may be signed in already, and a link you click in Threadbear opens there
too. With `agent-window on`, `--agent-browser` overrides that, for when you ask for it, and
without BrowserBear in your main profile, or with `agent-only` on, `handoff` brings the
agents' window to the front, with any of the browser's own sheets (a passkey, a
permission): you sign in once per account, there, and those sign-ins stay in that folder.
Threadbear's Browser panel lists a thread's pages with a still of each, and its Show
window button brings one forward, if it has a window.

Why Helium (checked 8 Nov 2026, Helium 0.21, with windows): Google's sign-in accepts it with scripted
input and the port open, as it does real Chrome (it rejects CEF and headless Chrome
with "This browser or app may not be secure"). It's signed with Apple's passkey
entitlement for browsers, so Touch ID passkeys work, which is why BrowserBear launches
the installed app as it ships and never bundles or re-signs it. Unlike Google Chrome,
it still takes `--load-extension`. It updates itself. 1Password's app doesn't connect to
it; `browserbear fill` signs in from 1Password without that. It types into the page over
the debugging port, so it doesn't need a window, and 1Password's own prompt asks you.

Known limits: frames from other origins in `probe` aren't covered yet. The debugging port is
open to this machine only (127.0.0.1), but any program on it, Mac or Linux, can reach it,
even one running as another user (BrowserBear's socket is open only
to yours), so only sign this browser in to what you'd let your agents use.

## When someone else has the Mac's screen

With fast user switching, or at the login window, macOS shows another user's session and
Chrome usually stops drawing yours. Your agents carry on: opening pages, clicking, typing and
reading all work, and so do screenshots in the agents' browser, which has no window.
In your own Chrome a screenshot used to wait 20 s for a frame that never came. Now, unless
Chrome is still drawing the page, `shot` saves a copy of the page from your tab and pictures
that in the agents' browser, and says so on stderr. The copy is kept in memory only, runs no
scripts and can't reach the network, and passwords go into it as dots.

A saved copy leaves out what's typed in fields, charts drawn on a canvas and scroll
positions, so `shot` puts those back, in the page and in frames from the same site. It can't
always: a frame from another site shows as it first loaded, a canvas drawn with another
site's images is blank, and if the copy's fields don't line up with the page's, none of what's
typed there is shown. The note on stderr says which of these happened. Two more differences:
animations are where they stopped (a page that fades its content in may show it missing), and
web fonts Chrome doesn't save are plainer.

The panel's stills of your own Chrome's tabs wait until you're back. With `agent-window on`
the agents' browser has windows on your screen too, so it can't be relied on to draw the copy:
`shot` says so instead of trying. `browserbear agent-window off` makes it work.

## Threadbear's Browser panel

The panel lists the pages a thread is using, in the agents' browser and in your own
Chrome profiles, each with a still of the page, the agent's mark (working, your turn)
and a Show window button that brings the page's real window to the front. It doesn't
stream pages or send input into them: you use the real window. It all goes through the
service's private Unix socket, and only the thread a page belongs to gets its still.

Stills of pages in the agents' browser are at most 3 s old while the panel asks. A page
in one of your Chrome profiles is captured through the extension's debugger, which keeps
Chrome's "started debugging" bar up, so its still is refreshed every 20 s at most, and
never while it's in your own window after a handoff. The service tracks the pages threads
use in `panel-tabs.json` (0600): profile, tab, thread and handoff count, no URLs or
credentials. So that a tab that has gone can be explained, the addresses (without the
query) and titles of agents' tabs are kept for two days in `seen-tabs.json`, and the
agents' browser lists its open pages in `agent/tabs.json`.
Stills stay in memory.

`browserbear handoff <tab>` on a page in the agents' browser (when it has windows and it's allowed, above) also asks Threadbear to
show the thread's Browser panel (without switching the thread you're on), as that
browser has no pill in the page; the panel's Done button finishes `handoff --wait`.

Threadbear's "Open in Chrome ›" menu on a link uses two more of the panel's commands,
which belong to no thread. `panelChromeWindows` lists your own Chrome windows (not the
agents' browser, nor BrowserBear's window) by profile, the one you were last in first,
with each tab's title, address and icon. The icons come from Chrome's own favicon cache
(the extension's `favicon` permission), so no site is asked for one. `panelChromeOpen`
opens an http(s) link as a new tab in the window picked and brings that window forward.
A profile whose extension is older than 0.3.19 is left out of the list.

## Install (for now)

You need macOS, Google Chrome and Node 22 or newer (`node -v`).

```sh
git clone https://github.com/mikecann/browserbear.git
cd browserbear
./scripts/install.sh     # native host for every profile, and `browserbear` in ~/.local/bin
```

Keep the folder where it is: Chrome runs the host from it. If `browserbear` isn't
found afterwards, `~/.local/bin` isn't on your PATH: add
`export PATH="$HOME/.local/bin:$PATH"` to `~/.zshrc` and open a new terminal.
The installer pins the `node` it found, so run it again after switching Node versions.

That's all agents need to look things up: they use [a browser of their own](#which-browser-agents-use),
[Helium](https://helium.computer) if you have it, else Google Chrome with a profile of its
own, with no window. Try it with `browserbear open https://example.com`.

For jobs that need your sign-ins, add the extension to each Chrome profile you want agents
to use, then say which one you keep open: `browserbear main-profile <its email>`. The Chrome Web
Store listing is live (unlisted): `./scripts/install.sh --store` makes Chrome offer it in
every profile, and each one asks you once. The store build can be a few versions behind
this repo, so to get fixes first, load it unpacked instead: `chrome://extensions`, turn
on Developer mode, Load unpacked, pick this repo's `extension` folder. For uploads, open
the extension's Details and turn on "Allow access to file URLs". The extension's id is
fixed (`iljcldkflmlnmfhbllafbbfnchhoccok`) by the key in its manifest.

The extension opens a setup page when it's first added, and again whenever you
click its toolbar button. It checks the Mac side, the name agents will use for that
profile, and file access, and each row turns green by itself once it's done.
`browserbear profiles` shows which profiles are connected.

### On Linux

A Linux machine with no screen (a cloud runner, say) has no Chrome of yours to use, so
there BrowserBear is just the agents' own browser: windowless, signed out, and with the
same commands. `--profile` can be left out. You need Node 22 or newer, and Google Chrome
from [Google's own package](https://www.google.com/chrome/), which needs root once:

```sh
curl -fLO https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb
sudo apt-get install ./google-chrome-stable_current_amd64.deb
```

BrowserBear itself needs no root:

```sh
git clone https://github.com/mikecann/browserbear.git
cd browserbear
./scripts/install.sh     # just `browserbear` in ~/.local/bin, with this node pinned
browserbear open https://example.com
```

- It looks for `google-chrome-stable`, `google-chrome`, then `chromium` on the PATH;
  `BROWSERBEAR_AGENT_APP=/path/to/program` picks another. Tested with Google Chrome 159 on
  Ubuntu 24.04, not with Chromium. Ubuntu's `chromium` is a snap, and snaps can't open
  hidden folders in your home, so it probably needs `BROWSERBEAR_HOME` set to a folder that
  isn't hidden.
- Its files are in `$XDG_STATE_HOME/browserbear`, or `~/.local/state/browserbear`
  (`BROWSERBEAR_HOME` overrides both).
- Chrome's sandbox stays on. Where it can't start (as root, in many containers, or for a
  copy of Chrome Ubuntu doesn't know), `open` fails and says so rather than run without it.
- What needs you or your Chrome (`profiles`, `handoff`, `focus`, `fill`, `main-profile`,
  `agent-only`, `agent-window`, and Threadbear's Browser panel) refuses and says the job
  needs your Mac.
- Text shortcuts are Control's (`key Control+a`); `Meta+a`, `c`, `x`, `v` and `z` stand
  for them, so what an agent learnt on a Mac works.
- When Chrome is updated on disk, it's restarted the next time a page is opened with none
  open. On a Mac that happens at once, as pages there stop loading.
- Some sites refuse a data-centre address whatever the browser: 13 of 20 everyday sites
  loaded from Hetzner, against 18 from home (28 Dec 2026).

## Use

```sh
browserbear profiles
browserbear tabs --profile Work
browserbear claim studio.youtube.com          # one of your open tabs, and what's on it
browserbear open https://example.com --profile Work
browserbear click 1234 e12
browserbear click 1234 --text "Regular email"  # or --css "a[title=Edit]" --nth 2, for what snap can't name
browserbear type 1234 e7 "Hello" --submit
browserbear upload 1234 e12 ~/talk.mp3         # e12 can be the "Choose files" button
browserbear download 1234 <url> --to ./files/  # with the tab's sign-in; prints the path
browserbear secret 1234 e9 --to ~/.config/gemini/api-key  # a key shown in the page, never printed
browserbear read 1234                          # page text; long pages go to a file
browserbear shot 1234                          # prints the PNG path
browserbear handoff 1234                       # your turn: the tab comes forward in your Chrome
browserbear handoff 1234 --wait                # ...and the agent carries on by itself when you've finished
```

Agents work in a window of BrowserBear's own, so they never take over the tab
you're looking at. When an agent needs you to do something in one of its tabs
(sign in, pay, approve), `handoff` moves the tab into the Chrome window you
last used and brings it to the front. `open` and `goto` say so when a page looks like
a sign-in. Given a URL, `handoff` finds the agent tab on that page; Threadbear
does that when you click a link an agent gave you, so you don't end up with
two tabs of the same sign-in.

A tab behind another one, or in a window you've covered, is hidden to Chrome,
which then slows the page's timers to once a second, and to once a minute after
five minutes. Apps that draw on timers crawl: YouTube Studio's analytics took a
minute a page instead of 8 s. So before each command BrowserBear has an agent's
hidden tab treat itself as in front (Chrome's focus emulation, which brings no
window forward). Your own tabs are left hidden, since one that thinks it has
focus could mark your messages read; a command on one says so on stderr, and
`show` brings it forward in its window.

Your own tabs stay yours. An agent can look at one (`snap`, `read`, `shot`,
`eval`, `show`) without it getting marked, but `click`, `hover`, `type`, `key`, `goto`,
`upload`, `dialog`, `fill` and `cdp` refuse a tab no agent opened until it's lent with
`claim` (by address, title or id) or `--user-tab`. `close` refuses your tabs,
and agent tabs that were handed to you, unless it's given `--user-tab`, since you
may be halfway through something there. `tabs` marks yours `(the user's)`, and
`open --id` prints just the new tab's id, so an agent never has to find its tab
again by grepping for its address. Grepping is how one closed Mike's X tab while he
was replying to his launch post, since he had the same page open. `release` takes
the marks off a tab and lets go of it, debugger and all, rather than 30 s later. Any
command on a tab handed to the user says on stderr that it attached the debugger
there; `handoff --wait` watches without it.

With `--wait`, you don't have to go back and tell the agent you've finished. It
waits (run it as a background task) until the tab has left the page it was handed
over on and settled somewhere that isn't another sign-in step, so a password page
leading to a code page leading to a consent page still counts as one job. The bar
on the tab has a Done button for whatever that can't see. When you've finished the
bar goes green and says "Thanks, carrying on", then fades, and the command prints
where the tab ended up. If a page's address won't change, or a checkout has several
steps, the agent says what finished looks like: `--until-url '*console.cloud.google.com/*'`
or `--until-text "Payment received"`, or both, which then must both be true. If
that's already true in the first few seconds, before you've had a chance to do
anything, it stops with an error (exit 1) rather than say you've finished: the agent
asked for the page you start on, not the one you end on. Exits 0 when you've
finished (including if you drag the tab back to BrowserBear's window), 2 if you
closed the tab and 124 at the
timeout (`--timeout <seconds>`, 20 minutes by default). The wait watches the tab's
address and a yes-or-no question to the page, without attaching a debugger just
to monitor it.

Every tab an agent uses is marked, so you can tell it from yours. The tab's
title starts with 🐻 and the thread's name, its icon gets a dot (green while
the agent works in it, amber when it's handed to you, grey while the thread
has it but isn't using it right now), and a pill in the page says what the
agent is doing, with Open thread (in the Threadbear app, or its website without it), Stop and ✕ (leave this tab alone). The marks
come off when the thread finishes its turn without needing you. The CLI passes
`THREADBEAR_THREAD_ID` along and the service asks Threadbear's `tb` for the
thread's name and state; outside Threadbear the tab just says "agent". The
pill steps aside while the agent clicks or takes a screenshot, and agents see
the page's own title.

Uploads never open Chrome's file picker. Give `upload` the file input itself
(`snap` lists them as `file-input`, hidden ones too, since sites usually hide the
real one), the button or label that stands for it, or a CSS selector, and it
finds the input and sets the files there. A button whose input only appears when
it's clicked gets clicked, with the picker caught before it opens. Pages that use
`showOpenFilePicker` instead of an input can't be filled this way.

Downloads never go to `~/Downloads`. macOS keeps agents out of that folder, so a
file Chrome saved there was a path they couldn't open. `download` has the
extension fetch the file with the profile's cookies (and no CORS in the way), and
the service writes it under `~/Library/Application Support/BrowserBear/out/downloads/`.
`--to` moves it somewhere of the agent's. In the agents' browser, and from an
extension that hasn't reloaded since, the fetch happens inside the page instead,
which needs the file to be on the page's own site or to allow it.

When a tab stops answering, BrowserBear works out why instead of timing out
again and again. If Chrome answers but the page doesn't, the page's own scripts
are stuck or flat out (a live chart did this on BTC Markets), and the agent is
told to wait or open the page fresh; after that, each command takes a quick look
first rather than waiting the full 20 s. If Chrome doesn't answer either, the
debugger session is stuck, so BrowserBear drops it and starts a fresh one,
sending the command again only if it just reads the page.

A page that fails to load comes back as an error from `open` and `goto` saying why
(`certificate error on example.com (net::ERR_CERT_COMMON_NAME_INVALID)`), with the
tab's id, rather than looking like success. Chrome keeps debuggers out of its warning
pages (certificate errors, Safe Browsing), so `read`, `snap` and `eval` name the problem
there, and `goto` still gets the tab out, through `chrome.tabs` instead of the debugger.

A real click on a link that changes nothing but focus gets clicked again by
script, since following a link twice is harmless. For anything else that ignores
a real click, the agent is told about `--script`.

`browserbear help` lists every command but `cdp` (a raw DevTools call, for working on
BrowserBear itself).

## Tests

```sh
npm test
```

The end-to-end test plays the extension over native messaging to the real host, which
starts the real service, which the real CLI talks to. No Chrome needed.

It runs on Linux too, with the Chrome installed there. The tests that play a Chrome of
the user's only mean something on a Mac, so they're skipped, each saying why.

The `*-props.test.mjs` files are random tests: each tries a few hundred generated cases
(wire framing cut at every point, snapshot diffs, handoff waits, calls racing timeouts
and disconnects, command lines) and shrinks a failure to the smallest case that still
fails, printing the seed. `PROP_SEED=<seed>` replays it and `PROP_RUNS=<n>` changes how
many cases each tries. The helper, `test/prop.mjs`, has no dependencies.

## Keys shown in a page

`browserbear secret <tab> <ref> --to <file>` takes an API key or token a page
shows (a field's value or an element's text, iframes included, like AI Studio's
in the Cloud console's frame) and writes it to a file only you can read, in a
folder only you can open if it makes one. It prints the key's length, and its last 4
characters if it's 16 or longer, never the key, so it stays out of the agent's transcript; `--replace`
writes a new key over the old file. It takes only the key, nothing around it, except a
scheme word in front that's part of the token (Fly.io's `FlyV1 fm2_…`, or `Bearer …`,
`Basic …`, `token …`), which it keeps. Where the element's value or text has no key in
a common format but a label on it does (its `aria-label`, `aria-labelledby`, `title`,
`alt` or `aria-description`, like the Google Cloud console's Copy button labelled
"Copy to clipboard: GOCSPX-…"), it takes just the key out of the label. Keys in common formats (Google's `AIza…` and `AQ.…`,
`sk-…`, GitHub's `ghp_…`, Slack's `xox…`, Fly.io's `FlyV1 fm2_…`, Stripe's and AWS's) are blanked in
everything else BrowserBear prints: snap, read, click diffs, eval and errors.
Screenshots still show them.

## Not yet

- No approvals yet for posting, sending or buying; Threadbear will own those.
- `secret` writes only to a file: not yet into Keychain or a Convex deployment's env.
- A LaunchAgent for the service. For now Chrome's native host and the CLI start it.
