"""Read-only Linux container smoke, native SQLite and restart persistence checks.
Requires the disposable container QA launcher. No student creation or production data.
"""
import json
import re
import subprocess
import sys
import time
from pathlib import Path
from urllib.parse import urlsplit
from playwright.sync_api import sync_playwright, expect

sys.path.insert(0, str(Path(__file__).resolve().parent))
from portal_acceptance import browser_for

BASE = 'https://localhost:15176'
OUT = Path('reports/portal-retest/container')


def docker(*args):
    return subprocess.check_output(['docker', *args], text=True, encoding='utf8', timeout=60).strip()


def main():
    runtime = json.loads((OUT / 'runtime.json').read_text(encoding='utf8'))
    name = runtime['container']
    assert re.fullmatch(r'ownclass-qa-[0-9a-f]{12}', name)
    config = json.loads(docker('inspect', name))[0]
    assert config['Config']['Labels']['ownclass.qa'] == 'disposable'
    assert config['Config']['User'] == 'node'
    assert config['Mounts'][0]['Type'] == 'volume'
    assert config['Mounts'][0]['Name'] == runtime['volume']
    assert config['NetworkSettings']['Ports']['8787/tcp'][0]['HostIp'] == '127.0.0.1'
    probe = """
      import Database from 'better-sqlite3';
      import fs from 'node:fs';
      const files=['ownclass.db','ownclass.authority.db','ownclass.annotation.db','ownclass.cognitive.db'];
      const stores=files.map(name=>{
        const db=new Database('/app/data/'+name,{readonly:true,fileMustExist:true});
        const integrity=db.pragma('integrity_check',{simple:true});
        const schema=db.prepare(\"SELECT name FROM sqlite_master WHERE type='table' ORDER BY name\").all();
        const incarnation=name==='ownclass.authority.db'?db.prepare('SELECT * FROM restore_incarnations ORDER BY incarnation').all():null;
        db.close();return {name,integrity,schema,incarnation};
      });
      process.stdout.write(JSON.stringify({uid:process.getuid(),stores,dslExampleBytes:fs.statSync('/app/docs/dsl/完整样例.md').size}));
    """
    before = json.loads(docker('exec', name, 'node', '--input-type=module', '-e', probe))
    assert before['uid'] != 0
    assert before['dslExampleBytes'] > 0
    assert all(store['integrity'] == 'ok' and store['schema'] for store in before['stores'])
    assert before['stores'][1]['incarnation']
    results = [{'operation': 'Linux非root运行、原生SQLite四库及DSL运行文件', 'passed': True}]
    with sync_playwright() as p:
        browser = browser_for(p)
        try:
            for mobile in (False, True):
                mode = 'touch' if mobile else 'desktop'
                ctx = browser.new_context(viewport={'width': 390 if mobile else 1280, 'height': 844}, is_mobile=mobile, has_touch=mobile, locale='zh-CN', service_workers='block', ignore_https_errors=True)
                ctx.route('**/*', lambda route: route.continue_() if urlsplit(route.request.url).netloc == urlsplit(BASE).netloc else route.abort())
                page = ctx.new_page()
                errors = []
                page.on('pageerror', lambda error: errors.append(str(error)))
                for path in ('/s/login', '/t/login'):
                    page.goto(BASE + path)
                    page.wait_for_load_state('networkidle')
                    expect(page.locator('input').first).to_be_visible()
                    assert 'OwnClass' in page.title()
                    assert page.evaluate('document.documentElement.scrollWidth <= window.innerWidth + 1')
                    page.screenshot(path=str(OUT / (mode + '-' + path[1] + '-login.png')), full_page=True)
                page.goto(BASE + '/t/ink-feel')
                page.wait_for_load_state('networkidle')
                canvas = page.locator('canvas')
                expect(canvas).to_be_visible()
                counter = page.get_by_text(re.compile(r'有效笔画：\s*0'))
                expect(counter).to_be_visible()
                counter_layout = counter.evaluate('''(el) => {
                    const range = document.createRange();
                    range.selectNodeContents(el);
                    const lines = new Set([...range.getClientRects()].map(rect => Math.round(rect.top)));
                    const box = el.getBoundingClientRect();
                    return {lines: lines.size, left: box.left, right: box.right, viewport: innerWidth};
                }''')
                assert counter_layout['lines'] == 1, (mode, 'stroke counter wraps', counter_layout)
                assert 0 <= counter_layout['left'] < counter_layout['right'] <= counter_layout['viewport']
                if mobile:
                    page.set_viewport_size({'width': 320, 'height': 844})
                    assert page.evaluate('document.documentElement.scrollWidth <= window.innerWidth + 1'), '320px ink layout overflows'
                    expect(counter).to_be_visible()
                    page.screenshot(path=str(OUT / 'touch-narrow-ink-lab.png'), full_page=True)
                    page.set_viewport_size({'width': 390, 'height': 844})
                bounds = canvas.bounding_box()
                assert bounds is not None
                touch = ctx.new_cdp_session(page) if mobile else None

                def stroke():
                    points = [(bounds['x'] + bounds['width'] * x, bounds['y'] + bounds['height'] * y) for x, y in ((0.2, 0.4), (0.4, 0.5), (0.6, 0.55))]
                    if touch:
                        for index, (x, y) in enumerate(points):
                            touch.send('Input.dispatchTouchEvent', {'type': 'touchStart' if index == 0 else 'touchMove', 'touchPoints': [{'x': x, 'y': y, 'radiusX': 2, 'radiusY': 2, 'force': 0.5, 'id': 1}]})
                        touch.send('Input.dispatchTouchEvent', {'type': 'touchEnd', 'touchPoints': []})
                    else:
                        page.mouse.move(*points[0])
                        page.mouse.down()
                        for x, y in points[1:]:
                            page.mouse.move(x, y, steps=10)
                        page.mouse.up()

                stroke()
                expect(page.get_by_text(re.compile(r'有效笔画：\s*1'))).to_be_visible()
                assert canvas.evaluate('(el) => el.getContext("2d").getImageData(0, 0, el.width, el.height).data.some((value, i) => i % 4 === 3 && value > 0)')
                page.get_by_role('button', name='撤销', exact=True).click()
                expect(page.get_by_text(re.compile(r'有效笔画：\s*0'))).to_be_visible()
                page.get_by_role('button', name='重做', exact=True).click()
                expect(page.get_by_text(re.compile(r'有效笔画：\s*1'))).to_be_visible()
                page.get_by_role('button', name='橡皮擦', exact=True).click()
                stroke()
                expect(page.get_by_text(re.compile(r'有效笔画：\s*0'))).to_be_visible()
                page.get_by_role('button', name='撤销', exact=True).click()
                expect(page.get_by_text(re.compile(r'有效笔画：\s*1'))).to_be_visible()
                assert page.evaluate('document.documentElement.scrollWidth <= window.innerWidth + 1')
                page.screenshot(path=str(OUT / (mode + '-ink-lab.png')), full_page=True)
                if touch:
                    touch.detach()
                results.append({'mode': mode, 'operation': '独立手写画布真实绘制、撤销、重做、擦除及撤销擦除', 'passed': True, 'input': 'Chromium touch emulation' if mobile else 'mouse'})
                assert not errors, errors
                results.append({'mode': mode, 'operation': 'HTTPS桌面/触屏登录页面、资源和深链接', 'passed': True, 'pageErrors': errors})
                health = ctx.request.get(BASE + '/api/public/health')
                assert health.status == 200
                for path in ('/api/nonexistent-container-probe', '/assets/nonexistent-container-probe.js', '/secret.key', '/%252e%252e%252fsecret.key'):
                    response = ctx.request.get(BASE + path, headers={'Accept': 'text/html'})
                    assert response.status == 404, (path, response.status)
                    assert '<!doctype html' not in response.text().lower()
                ctx.close()
            docker('stop', '--time', '20', name)
            stopped = json.loads(docker('inspect', name))[0]
            assert stopped['State']['ExitCode'] == 0, stopped['State']
            assert not stopped['State']['OOMKilled']
            docker('start', name)
            ctx = browser.new_context(ignore_https_errors=True)
            deadline = time.monotonic() + 60
            while True:
                try:
                    if ctx.request.get(BASE + '/api/public/health', timeout=2000).status == 200:
                        break
                except Exception:
                    pass
                assert time.monotonic() < deadline, 'container did not recover after restart'
                current = json.loads(docker('inspect', name))[0]
                assert current['State']['Running'], current['State']
                time.sleep(0.5)
            ctx.close()
            after = json.loads(docker('exec', name, 'node', '--input-type=module', '-e', probe))
            assert after == before, 'store schema/incarnation changed across plain restart'
            results.append({'operation': '真实SIGTERM退出0、相同卷重启及四库状态保持', 'passed': True})
        finally:
            browser.close()
    (OUT / 'results.json').write_text(json.dumps({'imageId': runtime['imageId'], 'checks': results, 'scope': 'Anonymous portal and local-only ink interactions; no authenticated teaching workflow, physical stylus or public Caddy TLS verified.'}, ensure_ascii=False, indent=2), encoding='utf8')
    print(json.dumps(results, ensure_ascii=True), flush=True)


if __name__ == '__main__':
    main()
