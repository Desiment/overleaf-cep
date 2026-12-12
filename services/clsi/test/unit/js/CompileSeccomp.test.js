import { describe, it, expect } from 'vitest'
import fs from 'node:fs'

const profile = JSON.parse(fs.readFileSync(new URL('../../../seccomp/clsi-profile.json', import.meta.url), 'utf8'))

describe('compile seccomp profile', () => {
  it('allows Docker init to establish the build process group', () => {
    expect(profile.syscalls.find(rule => rule.name === 'setpgid')).toEqual({
      name: 'setpgid', action: 'SCMP_ACT_ALLOW', args: [],
    })
  })

  it('retains default denial and does not allow network or namespace administration', () => {
    expect(profile.defaultAction).toBe('SCMP_ACT_ERRNO')
    for (const name of ['socket', 'connect', 'mount', 'setns', 'unshare', 'ptrace']) {
      expect(profile.syscalls.some(rule => rule.name === name && rule.action === 'SCMP_ACT_ALLOW')).toBe(false)
    }
    expect(profile.syscalls.find(rule => rule.name === 'clone').args.length).toBeGreaterThan(0)
  })
})
