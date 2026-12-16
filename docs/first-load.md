# First-load performance

Extracted the original nine approved WebP images byte-for-byte from artwork.js. The small URL map keeps the existing UI contract. Banner is preloaded; eight catalog covers use native lazy loading before src assignment. All assets remain same-origin. No changes to prices, prompts, layout, payment, generation, D1, or production configuration.

The original artwork script was 378037 ASCII bytes; the replacement is 589 bytes. This is a script payload reduction, not a measured page load time or total network saving. Total WebP bytes: 283188. Actual savings depend on viewport, cache and transfer compression.

Before release: run tests/browser_catalog.py and tests/browser_recovery.py, then inspect cold and repeat visits using mobile/desktop Chromium, Android Chrome and Yandex Browser (Wi-Fi/mobile/VPN as available). Use fresh browser profiles and network throttling; compare document TTFB, FCP/LCP, image requests and failures. Check service-worker behavior separately (existing tests block service workers). Compare apex and www DNS, TLS and redirect chains. Do not assume asset optimization fixes the reported first-connection stall. No production changes or payments required.
