# gh-image-upload

Upload images to GitHub and get back a hosted URL — **without committing anything**.

GitHub hosts images at `https://github.com/user-attachments/assets/<uuid>` when you drag them into an issue or discussion editor. This tool automates that using Playwright + your system Chrome, so you can do it from the command line.

## Why

GitHub Discussions and Issues support inline images, but there's no official API for uploading them. The only way to get a properly hosted GitHub image URL (that renders for authenticated viewers) is through the web editor. This script drives that flow headlessly.

Useful when you're posting discussions or issues programmatically and need images without polluting your git history.

## Requirements

- macOS (uses Chrome at `/Applications/Google Chrome.app`)
- Node.js
- Google Chrome installed
- A GitHub org with Discussions enabled

## Install

```bash
git clone https://github.com/azeitler/gh-image-upload.git
cd gh-image-upload
npm install
```

## Usage

```bash
node upload.js <image-path> --org <github-org> [options]
```

**Options:**

| Flag | Description |
|---|---|
| `--org <org>` | GitHub org whose discussion editor to use (**required**) |
| `--cat <slug>` | Discussion category slug (default: `general`) |
| `--headed` | Show the browser window (useful for debugging) |
| `--reauth` | Clear saved session and log in again |

**Output:** The image URL is printed to stdout. Errors go to stderr.

## Example

```bash
# Upload a screenshot
node upload.js screenshot.png --org my-github-org

# → https://github.com/user-attachments/assets/4c992ef8-cde7-4bb3-90d9-28a32b2f598d

# Capture the URL in a script
URL=$(node upload.js screenshot.png --org my-github-org)
echo "![Screenshot]($URL)"
```

## First run

The first time you run it (or after `--reauth`), Chrome opens visibly for you to log in to GitHub. After that, the session is saved and all subsequent runs are headless.

**Session is stored at:** `~/.gh-image-upload/chrome-profile/`  
Delete this folder at any time to clear the session.

## How it works

1. Opens Chrome with a persistent profile (your login, your session)
2. Navigates to the org discussion editor (`/orgs/<org>/discussions/new`)
3. Triggers GitHub's built-in file upload via the hidden file input
4. Intercepts the upload policy response (`/upload/policies/assets`) which contains the final asset URL
5. Waits for the S3 upload to complete
6. Returns the URL and closes the browser

No drafts are saved. No discussions are created.

## Notes

- The resulting URLs require GitHub authentication to access (they're not publicly accessible via direct URL). They render correctly for any authenticated GitHub user viewing a discussion or issue.
- The org needs at least one discussion category. Use `--cat <slug>` to specify which one.
- Tested on macOS. Linux/Windows would need a different `CHROME_PATH`.

## License

MIT
