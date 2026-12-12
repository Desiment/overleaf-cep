import Path from 'node:path'
import Settings from '@overleaf/settings'
import _ from 'lodash'

// Shared by legacy compilation and both kinds of snapshot build. Administrative
// resource overrides remain in the existing compile-group configuration.
export function getContainerOptions(command, image, volumes, timeout, environment, compileGroup, cwd) {
  const timeoutInSeconds = timeout / 1000
  for (const hostVol in volumes) {
    if (volumes[hostVol].slice(-3).indexOf(':r') === -1) volumes[hostVol] += ':rw'
  }
  const env = { ...Settings.clsi.docker.env, ...environment }
  const match = image.match(/:([0-9]+)\.[0-9]+|:TL([0-9]+)/)
  const year = match ? match[1] || match[2] : 'rolling'
  env.PATH = `/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/usr/local/texlive/${year}/bin/x86_64-linux/`
  const options = {
    Cmd: command,
    Image: image,
    WorkingDir: cwd ? Path.posix.join('/compile', cwd) : '/compile',
    NetworkDisabled: true,
    User: Settings.clsi.docker.user,
    Env: Object.entries(env).map(([key, value]) => `${key}=${value}`),
    HostConfig: {
      Binds: Object.entries(volumes).map(([hostVol, dockerVol]) => `${hostVol}:${dockerVol}`),
      // Docker's create API expects the limit in HostConfig, in bytes.
      Memory: 1024 * 1024 * 1024,
      LogConfig: { Type: 'none', Config: {} },
      Ulimits: [{ Name: 'cpu', Soft: timeoutInSeconds + 5, Hard: timeoutInSeconds + 10 }],
      CapDrop: ['ALL'],
      SecurityOpt: ['no-new-privileges'],
    },
  }
  if (Settings.clsi.docker.seccomp_profile != null) options.HostConfig.SecurityOpt.push(`seccomp=${Settings.clsi.docker.seccomp_profile}`)
  if (Settings.clsi.docker.apparmor_profile != null) options.HostConfig.SecurityOpt.push(`apparmor=${Settings.clsi.docker.apparmor_profile}`)
  if (Settings.clsi.docker.runtime) options.HostConfig.Runtime = Settings.clsi.docker.runtime
  if (Settings.clsi.docker.Readonly) {
    options.HostConfig.ReadonlyRootfs = true
    options.HostConfig.Tmpfs = { '/tmp': 'rw,noexec,nosuid,size=65536k' }
    options.Volumes = { '/home/tex': {} }
  }
  for (const [key, value] of Object.entries(Settings.clsi.docker.compileGroupConfig?.[compileGroup] || {})) {
    _.set(options, key, value)
  }
  return options
}
