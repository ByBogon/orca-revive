# Import only a disposable, checksum-pinned image on the Windows CI runner.
$ErrorActionPreference = 'Stop'
if (!$IsWindows -or $env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted') {
  throw 'WSL provisioning requires a hosted Windows Actions runner.'
}
$name = 'Revive-CI-' + [guid]::NewGuid().ToString('N')
$folder = Join-Path $env:RUNNER_TEMP $name
$image = Join-Path $env:RUNNER_TEMP "$name.tar.gz"
$url = 'https://cdimage.ubuntu.com/ubuntu-base/releases/24.04/release/ubuntu-base-24.04.3-base-amd64.tar.gz'
$sha = '6bc2cde3930ad088b3bb46fa45279e96d25bc3810f209850ecbe4722711874f9'
curl.exe --fail --location --silent --show-error --retry 3 --max-time 120 -o $image $url
if ($LASTEXITCODE -ne 0 -or (Get-FileHash -Algorithm SHA256 $image).Hash -ne $sha) {
  throw 'Ubuntu base image did not match its pinned digest.'
}
wsl.exe --version
wsl.exe --import $name $folder $image --version 2
if ($LASTEXITCODE -ne 0) { throw 'Cannot import the WSL2 test distribution.' }
"REVIVE_WSL_FIXTURE=$name" >> $env:GITHUB_ENV
$setup = @'
set -eu
test "$WSL_DISTRO_NAME" = "$1"
uname -sr
grep -qi 'microsoft.*WSL2' /proc/sys/kernel/osrelease
test -x /usr/bin/script
test -n "$(wslpath -u "$2")"
"$(wslpath -u "$2")" -p 'process.platform + " " + process.version'
export DEBIAN_FRONTEND=noninteractive
apt-get -o Acquire::Retries=2 -o Acquire::Languages=none update -qq
apt-get -o Acquire::Retries=2 install -y -qq --no-install-recommends zsh fish
bash --version | head -n 1
zsh --version
fish --version
'@
$node = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
wsl.exe --distribution $name --exec /bin/bash --noprofile --norc -c ($setup.Replace("`r", "")) revive $name $node
if ($LASTEXITCODE -ne 0) { throw 'The WSL2 kernel, interop or required shells are unavailable.' }
