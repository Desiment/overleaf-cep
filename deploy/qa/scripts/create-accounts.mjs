// Bootstrap synthetic QA accounts only; receive credentials over stdin.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import Registration from '/overleaf/services/web/app/src/Features/User/UserRegistrationHandler.mjs'
assert.equal(process.env.OVERLEAF_APP_NAME, 'Overleaf isolated QA')
let input = ''
for await (const chunk of process.stdin) input += chunk
try {
  for (const [role, account] of Object.entries(JSON.parse(input))) {
    assert.match(account.email, /^qa-(owner|editor)-[a-f0-9]+@example\.test$/)
    await Registration.promises.registerNewUser({ ...account, first_name: 'QA', last_name: role, analyticsId: randomUUID() })
    console.log(`Created QA ${role}`)
  }
  process.exit(0)
} catch (error) {
  // Do not serialize error contexts containing the registration request.
  console.error(error.message)
  process.exit(1)
}
