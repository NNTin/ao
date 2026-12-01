export NPM_CONFIG_PREFIX="${NPM_CONFIG_PREFIX:-/opt/ao-npm}"

if [ "$(id -u)" = "0" ]; then
  PATH="/usr/local/bin:$NPM_CONFIG_PREFIX/bin:$PATH"
else
  PATH="${HOME:-/home/ao}/.local/bin:/usr/local/bin:$NPM_CONFIG_PREFIX/bin:$PATH"
fi

export PATH
