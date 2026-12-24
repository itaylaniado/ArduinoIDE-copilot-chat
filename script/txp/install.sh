#!/bin/sh
# TXP Copilot installer for Arduino IDE 2.x (macOS, Linux).
#   curl -fsSL https://txpclass.com/copilot/install.sh | sh
#
# Arduino IDE has no "install plugin" screen: it loads .vsix files from ~/.arduinoIDE/plugins and unpacks
# each one once into ~/.arduinoIDE/deployedPlugins. It never overwrites an unpacked copy, so updating means
# moving the old one away first.
set -eu

fail() {
	echo "" >&2
	echo "TXP Copilot was not installed: $1" >&2
	exit 1
}

# Everything is inside a function so that a partly downloaded script does nothing.
main() {
	url="${TXP_COPILOT_URL:-https://txpclass.com/copilot}"
	ide="$HOME/.arduinoIDE"
	backup="$ide/txp-copilot-backup"
	file="txp-copilot.vsix"

	if pgrep -x "Arduino IDE" >/dev/null 2>&1 || pgrep -x "arduino-ide" >/dev/null 2>&1; then
		fail "Arduino IDE is open. Quit it, then run this command again."
	fi

	mkdir -p "$ide/plugins" "$ide/deployedPlugins"
	tmp=$(mktemp -d "$ide/txp-download.XXXXXX")
	trap 'rm -rf "$tmp"' EXIT
	trap 'exit 1' INT TERM

	echo "Downloading TXP Copilot..."
	curl -fL --progress-bar -o "$tmp/$file" "$url/$file" || fail "the download failed. Check your internet connection and try again."
	expected=$(curl -fsSL "$url/$file.sha256" | cut -d ' ' -f 1) || expected=""
	if command -v shasum >/dev/null 2>&1; then
		actual=$(shasum -a 256 "$tmp/$file" | cut -d ' ' -f 1)
	else
		actual=$(sha256sum "$tmp/$file" | cut -d ' ' -f 1)
	fi
	if [ -z "$expected" ] || [ "$expected" != "$actual" ]; then
		fail "the download is incomplete, or an update is being published right now. Try again in 10 minutes."
	fi

	# Only now touch the old version. Keep one backup of it.
	replaced=""
	for dir in plugins deployedPlugins; do
		for old in "$ide/$dir"/txp-copilot* "$ide/$dir"/copilot-chat-* "$ide/$dir"/[Gg]it[Hh]ub.copilot-chat-*; do
			[ -e "$old" ] || continue
			if [ -z "$replaced" ]; then
				rm -rf "$backup"
				replaced=yes
			fi
			mkdir -p "$backup/$dir"
			mv "$old" "$backup/$dir/"
		done
	done
	mv "$tmp/$file" "$ide/plugins/$file" || fail "could not write to $ide/plugins. Your old version is in $backup."

	echo ""
	echo "TXP Copilot is installed. Open Arduino IDE; the first start takes a little longer."
	if [ -n "$replaced" ]; then
		echo "The previous version was moved to $backup"
	fi
}

main
