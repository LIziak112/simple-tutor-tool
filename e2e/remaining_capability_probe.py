"""Probe known release gaps with synthetic data, never mark placeholders as success."""
import argparse
import json
import secrets
import sys
from pathlib import Path
from playwright.sync_api import sync_playwright
sys.path.insert(0, str(Path(__file__).resolve().parent))
from portal_acceptance import BASE, MD, browser_for, local_context, request

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--learning-only', action='store_true', help='Run only matrix, wrong-question and notebook checks')
args = parser.parse_args()
name = 'capability-learning' if args.learning_only else 'capability-gaps'
out = Path('reports/portal-retest') / (name + ('-production.json' if BASE.startswith('https:') else '-dev.json'))
checks = []
def check(name, expected, actual):
    checks.append({'name': name, 'expected': expected, 'actual': actual, 'status': 'passed' if actual == expected else 'gap'})

with sync_playwright() as p:
    browser = browser_for(p)
    teacher, student = local_context(browser), local_context(browser)
    try:
        key = secrets.token_hex(6)
        request(teacher, '/api/auth/register-teacher', {'username': 'gaps_'+key, 'password': secrets.token_urlsafe(24), 'displayName': 'Synthetic release probe'}, 201)
        learner = request(teacher, '/api/teacher/students', {'displayName': 'Synthetic learner'}, 201)['data']
        request(student, '/api/auth/student-link-login', {'loginToken': learner['linkToken']})
        unit = request(teacher, '/api/teacher/import/commit', {'markdown': MD, 'filename': 'gap-probe.md'})['data']
        for ordinal in (1, 2):
            assignment = request(teacher, '/api/teacher/assignments', {'title': 'Repeated source '+str(ordinal), 'unitIds': [unit['unitId']], 'studentIds': [learner['student']['id']]}, 201)['data']['assignments'][0]
            attempt = request(student, '/api/student/assignments/'+assignment['id']+'/attempt', {})['data']
            run_id, node_id = attempt['runId'], next(iter(attempt['view']['nodes']))
            request(student, '/api/kernel/runs/'+run_id+'/commands', {'kind': 'submit_delivery', 'operationId': 'gap_'+secrets.token_hex(10), 'runId': run_id, 'nodeId': node_id, 'attemptIntent': {'mode': 'start_new', 'expectedAttemptCount': 0}, 'entries': [{'slotId': 'response', 'payload': {'kind': 'scalar', 'value': 'B'}}]}, role='student')
            request(student, '/api/student/assignments/'+assignment['id']+'/submit', {'runId': run_id})
        overview = teacher.request.get(BASE+'/api/teacher/analytics/overview?days=all').json()['data']
        check('two published assignments have matrix columns', 2, len(overview['matrix']['assignmentColumns']))
        wrong = student.request.get(BASE+'/api/student/wrong-questions').json()['data']['questions']
        check('same source question aggregates across two assignments', 1, len(wrong))
        notebook = student.request.get(BASE+'/api/student/notebook/questions/'+wrong[0]['questionId']).json()
        if notebook.get('ok'):
            check('question notebook contains both submitted rounds', 2, len(notebook['data']['rounds']))
        else:
            checks.append({'name': 'question notebook endpoint', 'status': 'gap', 'actual': notebook})
        if not args.learning_only:
            token = request(teacher, '/api/teacher/api-token', {})['data']['token']
            mcp = teacher.request.post(BASE+'/mcp', headers={'Authorization': 'Bearer '+token, 'Accept': 'application/json, text/event-stream'}, data={'jsonrpc': '2.0', 'id': 1, 'method': 'initialize', 'params': {'protocolVersion': '2025-03-26', 'capabilities': {}, 'clientInfo': {'name': 'local-release-probe', 'version': '1.0'}}})
            check('MCP initialize endpoint exists', True, mcp.status != 404)
            checks[-1]['httpStatus'] = mcp.status
            backup = teacher.request.get(BASE+'/api/teacher/backup/download')
            check('teacher backup download endpoint exists', True, backup.status != 404)
            checks[-1]['httpStatus'] = backup.status
    finally:
        teacher.close(); student.close(); browser.close()
out.write_text(json.dumps({'base': BASE, 'checks': checks}, ensure_ascii=False, indent=2), encoding='utf-8')
print(json.dumps(checks, ensure_ascii=True, indent=2))
raise SystemExit(1 if any(c['status'] == 'gap' for c in checks) else 0)
