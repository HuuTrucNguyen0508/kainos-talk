# Vencord Web, as shipped with Kainos Talk

`extension-chrome.zip` is Vencord's official Chrome extension build, unmodified, as published on
its [`devbuild` release](https://github.com/Vendicated/Vencord/releases/tag/devbuild) by Vencord's
own GitHub Actions. Kainos Talk ships it inside the app and loads it into the Discord tab; the app
never downloads Vencord.

| | |
|---|---|
| Version | 1.15.20 |
| Source | [Vendicated/Vencord at `v1.15.20`](https://github.com/Vendicated/Vencord/tree/v1.15.20) (commit `02579c42ad40e2beafe1fdab17e3ddcf81c57401`) |
| SHA-256 | `3a36212ee9b46ca1197909a35c5a4044606987eeaa93054c1e0fc930e21203d8` |
| Licence | GPL-3.0-or-later, see [LICENSE](LICENSE). Kainos Talk's own code stays MIT. |

## Moving to a newer build

`devbuild` is replaced in place on every Vencord commit, so the zip here is the only copy of this
build that Kainos can count on.

1. Download `extension-chrome.zip` from the `devbuild` release, and check that GitHub lists
   `github-actions[bot]` as its uploader:
   `gh api repos/Vendicated/Vencord/releases/tags/devbuild --jq '.assets[] | select(.name == "extension-chrome.zip") | .uploader.login, .digest'`
2. Read its version from `manifest.json`, and find that version's tag in Vencord's repository.
   Pick a build made from a version tag, so the source link above stays exact.
3. Replace `extension-chrome.zip` here, and fetch `LICENSE` again from that tag.
4. Put its `sha256sum` and version in `VENCORD_BUILD` (`desktop/src/shared/vencord.ts`) and in
   the table above.
5. Run the desktop unit tests. One of them fails unless the zip here matches the pin.
