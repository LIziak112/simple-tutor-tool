"""Anonymous ink-lab layout checks against the static production build only."""
import json
import re
import sys
from pathlib import Path
from urllib.parse import urlsplit
from playwright.sync_api import sync_playwright, expect

sys.path.insert(0, str(Path(__file__).resolve().parent))
from portal_acceptance import browser_for

BASE = 'http://localhost:15179'
OUT = Path('reports/portal-retest/ink-layout')


def main():
    OUT.mkdir(parents=True, exist_ok=True)
    results = []
    with sync_playwright() as playwright:
        browser = browser_for(playwright)
        try:
            for width in (320, 390, 1280):
                context = browser.new_context(viewport={'width': width, 'height': 844}, has_touch=width < 768, is_mobile=width < 768, service_workers='block')
                context.route('**/*', lambda route: route.continue_() if urlsplit(route.request.url).netloc == urlsplit(BASE).netloc and not urlsplit(route.request.url).path.startswith('/api/') else route.abort())
                page = context.new_page()
                errors = []
                page.on('pageerror', lambda error: errors.append(str(error)))
                page.goto(BASE + '/t/ink-feel')
                page.wait_for_load_state('networkidle')
                expect(page.locator('canvas')).to_be_visible()
                counter = page.get_by_text(re.compile(r'有效笔画：\s*0'))
                expect(counter).to_be_visible()
                geometry = counter.evaluate('''(el) => {
                    const range = document.createRange();
                    range.selectNodeContents(el);
                    const lines = new Set([...range.getClientRects()].map(rect => Math.round(rect.top)));
                    const box = el.getBoundingClientRect();
                    return {lines: lines.size, left: box.left, right: box.right, viewport: innerWidth};
                }''')
                assert geometry['lines'] == 1, (width, geometry)
                assert 0 <= geometry['left'] < geometry['right'] <= width, (width, geometry)
                assert page.evaluate('document.documentElement.scrollWidth <= innerWidth + 1'), width
                for label in ('钢笔', '荧光笔', '橡皮擦', '撤销', '重做'):
                    expect(page.get_by_role('button', name=label, exact=True)).to_be_visible()
                assert not errors, errors
                page.screenshot(path=str(OUT / f'ink-{width}.png'), full_page=True)
                results.append({'width': width, 'counter': geometry, 'pageErrors': errors, 'passed': True})
                context.close()
        finally:
            browser.close()
    (OUT / 'results.json').write_text(json.dumps({'checks': results, 'scope': 'Static production build, anonymous ink page; API requests blocked, no business database or authentication.'}, ensure_ascii=False, indent=2), encoding='utf8')
    print(json.dumps(results, ensure_ascii=True))


if __name__ == '__main__':
    main()
