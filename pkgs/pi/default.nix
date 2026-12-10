{ stdenv, fetchurl, runCommand }:
let
  version = "1.9.0";
  platform = {
    aarch64-darwin = "darwin-arm64";
    x86_64-darwin = "darwin-x64";
    aarch64-linux = "linux-arm64";
    x86_64-linux = "linux-x64";
  }.${stdenv.hostPlatform.system};
  hashes = {
    darwin-arm64 = "44f7e12c56ab2e444014dfc1ac5356be074f035d581da2b308514216aa2d38b9";
    darwin-x64 = "e19cb8c6e05d7278af059d715027355962b886bea9d56b5f828a77d8df7a04b5";
    linux-arm64 = "e3608e828dacdfaf0e02f5fece102ce71a11659027f2c8c902818684de1e27ad";
    linux-x64 = "fd0226bf0c1d11de33d7915d61fabc06f06c0549e9a5f2d4d936636a0293e842";
  };
  archive = fetchurl {
    url = "https://github.com/earendil-works/pi/releases/download/v${version}/pi-${platform}.tar.gz";
    sha256 = hashes.${platform};
  };
in
runCommand "pi-upstream-${version}" { inherit version; } ''
  mkdir -p "$out/bin"
  tar -xzf ${archive} --strip-components=1 -C "$out/bin"
  test "$("$out/bin/pi" --version)" = "${version}"
''
