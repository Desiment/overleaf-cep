import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import Path from 'node:path'
import os from 'node:os'
import { PassThrough } from 'node:stream'
import { gzipSync } from 'node:zlib'

describe('snapshot build sandbox', () => {
  beforeEach(async ctx => {
    ctx.root = await fs.mkdtemp(Path.join(os.tmpdir(), 'build-sandbox-test-'))
    ctx.settings = {
      path: { compilesDir: ctx.root, sandboxedCompilesHostDirCompiles: ctx.root },
      maxUploadSize: 1024 * 1024,
      clsi: { dockerRunner: true, docker: {
        image: 'texlive:2026.1', user: 'tex', env: { HOME: '/tmp', CLSI: 1, UNRELATED_SETTING: 'not-for-builds' },
        compileGroupConfig: { standard: { 'HostConfig.Memory': 2 * 1024 ** 3, 'HostConfig.PidsLimit': 100 } },
      } },
    }
    vi.doMock('@overleaf/settings', () => ({ default: ctx.settings }))
    ctx.stream = new PassThrough()
    ctx.container = {
      attach: vi.fn().mockResolvedValue(ctx.stream),
      start: vi.fn().mockImplementation(async () => {
        ctx.stdout.write('build stdout\n')
        ctx.stderr.write('build stderr\n')
      }),
      wait: vi.fn().mockImplementation(async () => {
        ctx.stream.emit('end')
        return { StatusCode: 0 }
      }),
      remove: vi.fn().mockResolvedValue(),
    }
    ctx.createContainer = vi.fn().mockImplementation(async options => {
      ctx.options = options
      return ctx.container
    })
    vi.doMock('dockerode', () => ({ default: class {
      createContainer = ctx.createContainer
      modem = { demuxStream: (_stream, stdout, stderr) => { ctx.stdout = stdout; ctx.stderr = stderr } }
    } }))
    ctx.module = await import('../../../app/js/BuildSandbox.js')
    ctx.run = (await import('../../../app/js/SnapshotBuildRunner.js')).runSnapshotBuild
    ctx.getContainerOptions = (await import('../../../app/js/DockerOptions.js')).getContainerOptions
    ctx.plan = (await import('../../../app/js/BuildPlan.js')).createBuildPlan({
      selectedFile: 'main.tex', configuration: {}, script: 'make "$1"',
    })
    ctx.request = { selectedFile: 'main.tex', configuration: {}, script: 'make "$1"', compileGroup: 'standard',
      resources: [{ path: 'main.tex', content: 'unpublished source' }] }
    ctx.sandboxRequest = { snapshot: { directory: Path.join(ctx.root, 'snapshot-abcdef') }, plan: ctx.plan, compileGroup: 'standard' }
    ctx.destination = name => {
      const mount = ctx.options.HostConfig.Binds.find(bind => bind.endsWith(':/output:rw'))
      return Path.join(mount.slice(0, -':/output:rw'.length), name)
    }
  })
  afterEach(async ctx => {
    vi.useRealTimers()
    await fs.rm(ctx.root, { recursive: true, force: true })
  })

  it('uses shared resource policy, one snapshot, offline networking and a read-only system', ctx => {
    const options = ctx.module.buildSandboxOptions(ctx.sandboxRequest)
    expect(options.Cmd).toEqual(ctx.plan.command)
    expect(options.WorkingDir).toBe('/compile')
    expect(options.Entrypoint).toEqual([])
    expect(options.NetworkDisabled).toBe(true)
    expect(options.HostConfig).toMatchObject({
      NetworkMode: 'none', ReadonlyRootfs: true, CapDrop: ['ALL'], SecurityOpt: ['no-new-privileges'],
      Memory: 2 * 1024 ** 3, PidsLimit: 100,
      Ulimits: [{ Name: 'cpu', Soft: 65, Hard: 70 }],
    })
    expect(options.HostConfig.Binds).toEqual([
      `${ctx.root}/snapshot-abcdef/source:/compile:rw`,
      `${ctx.root}/snapshot-abcdef/delivery:/output:rw`,
      `${ctx.root}/snapshot-abcdef/control:/runner:ro`,
    ])
    expect(options.Env).not.toContain('UNRELATED_SETTING=not-for-builds')
    expect(options.Env).toContain('HOME=/tmp')
    expect(options.Volumes).toBeUndefined()
  })

  it('sets the shared default to 1 GiB in Docker HostConfig and honors explicit overrides', ctx => {
    const options = ctx.getContainerOptions(['latexmk'], 'texlive', {}, 60000, {}, 'default')
    expect(options.Memory).toBeUndefined()
    expect(options.HostConfig.Memory).toBe(1024 ** 3)
    expect(ctx.getContainerOptions(['latexmk'], 'texlive', {}, 60000, {}, 'standard').HostConfig.Memory).toBe(2 * 1024 ** 3)
  })

  it('preserves configured TeX search paths but does not inherit arbitrary environment values', ctx => {
    ctx.settings.clsi.docker.env.TEXINPUTS = '/compile/tex//:'
    const options = ctx.module.buildSandboxOptions(ctx.sandboxRequest)
    expect(options.Env).toContain('TEXINPUTS=/compile/tex//:')
    expect(options.Env.every(value => !value.startsWith('UNRELATED_SETTING='))).toBe(true)
  })

  it('keeps security profiles and runtime, without an anonymous home volume', ctx => {
    Object.assign(ctx.settings.clsi.docker, { Readonly: true, seccomp_profile: '{}', apparmor_profile: 'compile', runtime: 'runsc' })
    const options = ctx.module.buildSandboxOptions(ctx.sandboxRequest)
    expect(options.HostConfig.SecurityOpt).toEqual(['no-new-privileges', 'seccomp={}', 'apparmor=compile'])
    expect(options.HostConfig.Runtime).toBe('runsc')
    expect(options.Volumes).toBeUndefined()
    expect(ctx.getContainerOptions([], 'texlive', {}, 60000, {}, 'standard').Volumes).toEqual({ '/home/tex': {} })
  })

  it('uses the normal image allowlist and registry mapping', ctx => {
    ctx.settings.clsi.docker.allowedImages = ['texlive:2026.1']
    assert.throws(() => ctx.module.buildSandboxOptions({ ...ctx.sandboxRequest, image: 'other' }), /not allowed/)
    ctx.settings.texliveImageNameOveride = 'registry.example/tex'
    expect(ctx.module.buildSandboxOptions(ctx.sandboxRequest).Image).toBe('registry.example/tex/texlive:2026.1')
  })

  it('rejects disabled sandboxing, invalid limits, unrelated roots and non-resource group overrides', ctx => {
    ctx.settings.clsi.dockerRunner = false
    assert.throws(() => ctx.module.buildSandboxOptions(ctx.sandboxRequest), /local execution is disabled/)
    ctx.settings.clsi.dockerRunner = true
    for (const timeout of [0, -1, Infinity, 600001]) {
      assert.throws(() => ctx.module.buildSandboxOptions({ ...ctx.sandboxRequest, timeout }), /timeout/)
    }
    assert.throws(() => ctx.module.buildSandboxOptions({ ...ctx.sandboxRequest, snapshot: { directory: ctx.root } }), /outside/)
    ctx.settings.clsi.docker.compileGroupConfig.standard['HostConfig.NetworkMode'] = 'none'
    assert.throws(() => ctx.module.buildSandboxOptions(ctx.sandboxRequest), /Unsupported/)
    delete ctx.settings.clsi.docker.compileGroupConfig.standard['HostConfig.NetworkMode']
    ctx.settings.clsi.docker.compileGroupConfig.standard['HostConfig.Memory'] = 0
    assert.throws(() => ctx.module.buildSandboxOptions(ctx.sandboxRequest), /memory limit/)
  })

  it('removes the container before resolving successful execution', async ctx => {
    const output = await ctx.module.runBuildSandbox(ctx.module.buildSandboxOptions(ctx.sandboxRequest), 1000)
    expect(output).toEqual({ exitCode: 0, stdout: 'build stdout\n', stderr: 'build stderr\n' })
    expect(ctx.container.remove).toHaveBeenCalledExactlyOnceWith({ force: true, v: true })
  })

  for (const code of [1, 2, 42, 137]) {
    it(`rejects process exit ${code} while retaining command logs`, async ctx => {
      ctx.container.wait.mockImplementation(async () => { ctx.stream.emit('end'); return { StatusCode: code } })
      await assert.rejects(ctx.module.runBuildSandbox(ctx.module.buildSandboxOptions(ctx.sandboxRequest), 1000), error => {
        expect(error.code).toBe(code)
        expect(error.output.stdout).toBe('build stdout\n')
        return true
      })
      expect(ctx.container.remove).toHaveBeenCalledOnce()
    })
  }

  it('handles Stop during startup without leaving a running container', async ctx => {
    const controller = new AbortController()
    ctx.container.start.mockImplementation(async () => controller.abort())
    ctx.container.wait.mockReturnValue(new Promise(() => {}))
    await assert.rejects(ctx.module.runBuildSandbox(ctx.module.buildSandboxOptions(ctx.sandboxRequest), 1000, controller.signal), { terminated: true })
    expect(ctx.container.remove).toHaveBeenCalledOnce()
  })

  it('does not create a container for an already stopped build', async ctx => {
    const controller = new AbortController()
    controller.abort()
    await assert.rejects(ctx.module.runBuildSandbox({}, 1000, controller.signal), { terminated: true })
    expect(ctx.createContainer).not.toHaveBeenCalled()
  })

  it('times out a stuck process and removes the entire container', async ctx => {
    vi.useFakeTimers()
    let started
    const waiting = new Promise(resolve => { started = resolve })
    ctx.container.wait.mockImplementation(() => { started(); return new Promise(() => {}) })
    const result = assert.rejects(ctx.module.runBuildSandbox(ctx.module.buildSandboxOptions(ctx.sandboxRequest), 20), { timedout: true })
    await waiting
    vi.advanceTimersByTime(20)
    await result
    expect(ctx.container.remove).toHaveBeenCalledOnce()
  })

  it('bounds command logs without waiting for an unbounded allocation', async ctx => {
    ctx.container.start.mockImplementation(async () => ctx.stdout.write(Buffer.alloc(3 * 1024 * 1024, 'x')))
    const output = await ctx.module.runBuildSandbox(ctx.module.buildSandboxOptions(ctx.sandboxRequest), 1000)
    expect(Buffer.byteLength(output.stdout)).toBe(2 * 1024 * 1024)
  })

  it('stages, executes and consumes explicit results, then removes only its own snapshot', async ctx => {
    await fs.writeFile(Path.join(ctx.root, 'unrelated-file'), 'keep')
    ctx.container.start.mockImplementation(async () => {
      ctx.stdout.write('custom log')
      await fs.writeFile(ctx.destination('output.pdf'), '%PDF-test')
    })
    const result = await ctx.run(ctx.request, async result => {
      expect(ctx.container.remove).toHaveBeenCalledOnce()
      expect(result.status).toBe('success')
      expect(result.warnings).toEqual(['synctex-missing'])
      expect(await fs.readFile(result.files.find(file => file.path === 'output.pdf').file, 'utf8')).toBe('%PDF-test')
      expect(ctx.options.Cmd).toEqual(ctx.plan.command)
      return 'cached'
    })
    expect(result).toBe('cached')
    expect(await fs.readdir(ctx.root)).toEqual(['unrelated-file'])
  })

  it('does not report success for a failed process even when it delivered a PDF', async ctx => {
    ctx.container.start.mockImplementation(async () => {
      ctx.stderr.write('script failed')
      await fs.writeFile(ctx.destination('output.pdf'), '%PDF-test')
    })
    ctx.container.wait.mockImplementation(async () => { ctx.stream.emit('end'); return { StatusCode: 42 } })
    await ctx.run(ctx.request, async result => {
      expect(result.status).toBe('failure')
      expect(result.exitCode).toBe(42)
      expect(result.files.map(file => file.path)).toEqual(['output.stdout', 'output.stderr', 'output.snapshot.json'])
      expect(await fs.readFile(result.files[1].file, 'utf8')).toBe('script failed')
    })
    expect(await fs.readdir(ctx.root)).toEqual([])
  })

  it('returns logs with failure when a successful process does not deliver a PDF', async ctx => {
    await ctx.run(ctx.request, async result => {
      expect(result.status).toBe('failure')
      expect(result.error.message).toMatch(/output.pdf/)
      expect(result.files).toHaveLength(3)
    })
  })

  it('collects the standard latex log after a failed process', async ctx => {
    ctx.container.start.mockImplementation(async () => {
      const mount = ctx.options.HostConfig.Binds.find(bind => bind.endsWith(':/compile:rw'))
      const source = mount.slice(0, -':/compile:rw'.length)
      await fs.mkdir(Path.join(source, 'aux'))
      await fs.writeFile(Path.join(source, 'aux/output.log'), 'latex failed')
    })
    ctx.container.wait.mockImplementation(async () => { ctx.stream.emit('end'); return { StatusCode: 1 } })
    await ctx.run({ ...ctx.request, script: undefined, configuration: { auxdir: 'aux' } }, async result => {
      expect(result.status).toBe('failure')
      const log = result.files.find(file => file.path === 'output.log')
      expect(await fs.readFile(log.file, 'utf8')).toBe('latex failed')
    })
  })

  it('warns about an unusable optional log without discarding a successful PDF', async ctx => {
    ctx.container.start.mockImplementation(async () => {
      await fs.writeFile(ctx.destination('output.pdf'), '%PDF-test')
      await fs.writeFile(ctx.destination('output.log'), '')
    })
    await ctx.run(ctx.request, async result => {
      expect(result.status).toBe('success')
      expect(result.warnings).toEqual(['build-log-unavailable', 'synctex-missing'])
      expect(result.files.some(file => file.path === 'output.pdf')).toBe(true)
    })
  })

  it('preserves the outer lifecycle timeout reason during execution', async ctx => {
    const controller = new AbortController()
    ctx.container.start.mockImplementation(async () => controller.abort(Object.assign(new Error('total timeout'), { timedout: true })))
    await assert.rejects(ctx.module.runBuildSandbox(ctx.module.buildSandboxOptions(ctx.sandboxRequest), 1000, controller.signal), { timedout: true })
    expect(ctx.container.remove).toHaveBeenCalledOnce()
  })

  it('does not remove an active snapshot or consume outputs when container removal fails', async ctx => {
    ctx.container.remove.mockRejectedValue(new Error('Docker unavailable'))
    const consume = vi.fn()
    await assert.rejects(ctx.run(ctx.request, consume), { cleanupUnsafe: true })
    expect(consume).not.toHaveBeenCalled()
    expect((await fs.readdir(ctx.root)).some(name => name.startsWith('snapshot-'))).toBe(true)
  })

  it('cleans the snapshot if output caching fails', async ctx => {
    await assert.rejects(ctx.run(ctx.request, async () => { throw new Error('cache failed') }), /cache failed/)
    expect(await fs.readdir(ctx.root)).toEqual([])
  })

  it('uses the same runner and limits for standard latexmk while respecting its root config', async ctx => {
    const request = { ...ctx.request, script: undefined,
      configuration: { outputdir: 'pdf', auxdir: 'aux' },
      resources: [...ctx.request.resources, { path: 'latexmkrc', content: '$out_dir="pdf"; $aux_dir="aux";' }],
    }
    ctx.container.start.mockImplementation(async () => {
      const mount = ctx.options.HostConfig.Binds.find(bind => bind.endsWith(':/compile:rw'))
      const source = mount.slice(0, -':/compile:rw'.length)
      await fs.mkdir(Path.join(source, 'pdf'))
      await fs.mkdir(Path.join(source, 'aux'))
      await fs.writeFile(Path.join(source, 'pdf/output.pdf'), '%PDF-test')
      await fs.writeFile(Path.join(source, 'aux/output.synctex.gz'), gzipSync('SyncTeX Version:1\nInput:1:/compile/main.tex\nOutput:pdf\nContent:\n!123\n'))
    })
    await ctx.run(request, async result => {
      expect(result.status).toBe('success')
      expect(result.warnings).toEqual([])
      expect(ctx.options.Cmd[0]).toBe('latexmk')
      expect(ctx.options.Cmd.some(arg => /^-(outdir|auxdir)=/.test(arg))).toBe(false)
      expect(ctx.options.HostConfig.Memory).toBe(2 * 1024 ** 3)
      expect(result.sourceRoot).toBe('/compile')
    })
  })

  it('removes the container on startup failure', async ctx => {
    ctx.container.start.mockRejectedValue(new Error('cannot start'))
    await assert.rejects(ctx.module.runBuildSandbox(ctx.module.buildSandboxOptions(ctx.sandboxRequest), 1000), /cannot start/)
    expect(ctx.container.remove).toHaveBeenCalledOnce()
  })

  it('removes the container on output-stream failure', async ctx => {
    ctx.container.start.mockImplementation(async () => ctx.stream.emit('error', new Error('stream failed')))
    await assert.rejects(ctx.module.runBuildSandbox(ctx.module.buildSandboxOptions(ctx.sandboxRequest), 1000), /stream failed/)
    expect(ctx.container.remove).toHaveBeenCalledOnce()
  })

  it('does not execute or retain a snapshot when sandbox validation fails', async ctx => {
    ctx.settings.clsi.docker.user = 'root'
    await assert.rejects(ctx.run(ctx.request, vi.fn()), /non-root/)
    expect(ctx.createContainer).not.toHaveBeenCalled()
    expect(await fs.readdir(ctx.root)).toEqual([])
  })

  it('rejects root execution and a compile group outside the configured allowlist', ctx => {
    ctx.settings.clsi.docker.user = '0:1000'
    assert.throws(() => ctx.module.buildSandboxOptions(ctx.sandboxRequest), /non-root/)
    ctx.settings.clsi.docker.user = 'tex'
    ctx.settings.allowedCompileGroups = ['other']
    assert.throws(() => ctx.module.buildSandboxOptions(ctx.sandboxRequest), /group not allowed/)
  })
})
