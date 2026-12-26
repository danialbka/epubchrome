# Page to EPUB

A Chrome extension that converts an article or web page into an EPUB file for offline reading. Conversion is local; no account or EPUBly cloud upload is required or offered.

## Features
- One-click conversion from the selected tab.
- Article extraction using the bundled Defuddle library.
- EPUB section structure, table of contents and images when available.
- EPUB downloaded directly to your device.

## Use
1. Open an ordinary HTTP or HTTPS web page that you are permitted to save.
2. Click the Page to EPUB icon.
3. Select **Download EPUB** and choose where to save it.

## Load from source
In Chrome, open `chrome://extensions`, enable Developer mode, select **Load unpacked**, and choose this directory. Chrome internal pages and some protected websites cannot be converted. Image embedding is best-effort.

## Privacy and support
[Privacy policy](PRIVACY.md). For support, use the repository's Issues page or the contact listed in the privacy policy.

## Credits
The extension bundles the MIT-licensed browser build of [Defuddle](https://github.com/kepano/defuddle). Article extraction was informed by the [Obsidian Web Clipper](https://github.com/obsidianmd/obsidian-clipper), which is MIT-licensed. No Obsidian Web Clipper source files are copied here.
