#!/usr/bin/env python3
"""Create new QA-only state. Never overwrite an existing environment or data tree."""
import hashlib
import json
import os
from pathlib import Path
import secrets
import sys
import urllib.request

if len(sys.argv) != 3:
    raise SystemExit('Usage: prepare.py /absolute/new/qa-data local-app-image')
root = Path(sys.argv[1])
image = sys.argv[2]
if not root.is_absolute() or ':' in str(root) or any(c in str(root) + image for c in '\n\r $#'):
    raise SystemExit('Use an absolute data path and a simple image tag without spaces')
env = Path(__file__).with_name('.env')
if root.exists() or env.exists():
    raise SystemExit('QA directory or .env already exists; inspect and reuse it, not reset it')
url = 'https://raw.githubusercontent.com/microsoft/playwright/v1.66.0/utils/docker/seccomp_profile.json'
with urllib.request.urlopen(url, timeout=30) as response:
    profile = response.read()
if hashlib.sha256(profile).hexdigest() != 'cc3e61cabda6bbc1e53e54d27ba4d55a9d3be829b6dd1a596f4a7b31b1cc7849':
    raise SystemExit('Playwright seccomp profile checksum mismatch')
policy = json.loads(profile)
# The upstream profile predates clone3. Return ENOSYS so modern glibc uses
# clone(), which the pinned Chromium user-namespace policy explicitly allows.
policy['syscalls'].append({'names': ['clone3'], 'action': 'SCMP_ACT_ERRNO', 'errnoRet': 38})
# Chromium chroots after entering its own user namespace. Permit the syscall,
# not the host capability: the browser still has cap_drop ALL and runs non-root.
policy['syscalls'].append({'names': ['chroot'], 'action': 'SCMP_ACT_ALLOW'})
root.mkdir(mode=0o755, parents=True)
for name in ['overleaf', 'mongo', 'redis', 'artifacts']:
    (root / name).mkdir(mode=0o755)
(root / 'playwright-seccomp.json').write_text(json.dumps(policy, indent=2) + '\n')
accounts = {role: {'email': f'qa-{role}-{secrets.token_hex(4)}@example.test',
                   'password': secrets.token_urlsafe(24)} for role in ['owner', 'editor']}
with os.fdopen(os.open(root / 'accounts.json', os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600), 'w') as stream:
    json.dump(accounts, stream)
with os.fdopen(os.open(env, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600), 'w') as stream:
    stream.write(f'QA_DATA_ROOT={root}\nQA_APP_IMAGE={image}\nQA_INVITE_SECRET={secrets.token_hex(32)}\n')
print('Created isolated QA state and private .env. Set artifacts ownership to browser UID 1000.')
