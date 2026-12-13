# Sutramandal Pass 2 (Slice A + Slice B) — Browser Upload Guide

## Important Capitalization Note
Your repository is named `Sutramandal` (capital **S**), so the live GitHub Pages URL is:
`https://project-vayga.github.io/Sutramandal/`

Make sure Google Cloud Console (Authorized redirect URIs) includes BOTH:
- `https://project-vayga.github.io/Sutramandal/`
- `https://project-vayga.github.io/Sutramandal/oauth-callback.html` (for Android/iPad Capacitor builds)

## Browser Upload Steps (Zero CLI)
1. Unzip `sutramandal-pass2-slice-ab-v2.zip`.
2. Open `github.com/Project-Vayga/Sutramandal` on GitHub.com.
3. Upload the root files (`index.html`, `manifest.webmanifest`, `sw.js`) via **Add file → Upload files** at the repo root and commit to `main`.
4. Navigate into `.github/workflows/`, click **Add file → Upload files**, drag `deploy-pages.yml` in, and commit to `main`.
5. Open the **Actions** tab and wait for **Deploy Sutramandal PWA to GitHub Pages** to turn green.
