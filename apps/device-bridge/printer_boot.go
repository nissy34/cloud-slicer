package main

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
)

// Printers that forget /etc when they restart: a Snapmaker U1 (stock firmware
// and paxx12's) keeps its root on a read-only image with a writable layer on
// /oem that S01aoverlayfs empties on every start, unless /oem/.debug exists. And
// even with the layer kept, the start-up sequence only runs the scripts the
// firmware image came with: the list of /etc/init.d/S* names is read before the
// writable layer is mounted. So the bridge's own S99 script alone never runs at
// start-up there. The bridge keeps the layer (/oem/.debug) and starts its script
// from S99input-event-daemon, a script every U1 firmware has, which runs after
// the layer is mounted and is read from it. Other U1 add-ons (HelixScreen) do
// the same. A firmware update empties the layer and removes /oem/.debug: the
// install line puts both back (the bridge itself stays in printer_data).

const (
	overlayScript = "/etc/init.d/S01aoverlayfs"
	keepLayer     = "/oem/.debug"
	bootHook      = "/etc/init.d/S99input-event-daemon"
)

// Each bridge (the everyday one, a test one) adds its own hook, around the
// script as it found it.
var (
	// Hidden, so the start-up sequence (S??*) does not also run it on its own.
	bootHookSaved = "/etc/init.d/.S99input-event-daemon.before-" + service
	bootHookMark  = "Cloud Slicer bridge hook (" + service + ")"
)

// forgetsEtc says whether this printer empties /etc when it starts (a U1).
func forgetsEtc(root string) bool {
	_, err := os.Stat(root + overlayScript)
	return err == nil
}

// bootHookScript is what takes S99input-event-daemon's place: the printer's own
// script first, as before, then the bridge's.
func bootHookScript(root, script string) string {
	return `#!/bin/sh
# ` + bootHookMark + `: this printer only runs the start-up scripts its firmware
# came with, so the Cloud Slicer bridge's own script is started from here, after
# the printer's script that was here before. Removing the bridge puts it back.
prev=` + shellQuote(root+bootHookSaved) + `
rc=0
if [ -x "$prev" ]; then
	"$prev" "$@"
	rc=$?
fi
if [ "$1" = start ] && [ -x ` + shellQuote(root+script) + ` ]; then
	` + shellQuote(root+script) + ` start
fi
exit $rc
`
}

var errNoBootHook = errors.New("this printer has no " + bootHook + " to start the bridge from")

// writeAtomic replaces path in one step (a new file renamed over it), so a
// power cut midway leaves the old file or the new one, never half of one.
func writeAtomic(path string, content []byte, mode os.FileMode) error {
	tmp := path + ".new-" + service
	if err := os.WriteFile(tmp, content, mode); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	if err := os.Rename(tmp, path); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}

// keepAcrossRestarts makes the bridge's start-up script (script) run when a
// printer that empties /etc starts again. It does nothing elsewhere and says
// whether it was needed. Running it again changes nothing. The printer's own
// script is never missing on the way: it is copied first, then replaced.
func keepAcrossRestarts(root, script string) (bool, error) {
	if !forgetsEtc(root) {
		return false, nil
	}
	hook, saved := root+bootHook, root+bootHookSaved
	want := bootHookScript(root, script)
	have, err := os.ReadFile(hook)
	if err != nil {
		return true, errNoBootHook
	}
	if _, err := os.Stat(root + keepLayer); os.IsNotExist(err) {
		if err := os.WriteFile(root+keepLayer, nil, 0o644); err != nil {
			return true, err
		}
	}
	if strings.Contains(string(have), bootHookMark) {
		if _, err := os.Stat(saved); err != nil {
			return true, errors.New("the printer's own " + bootHook + " is missing (" + saved + ")")
		}
		if string(have) == want {
			return true, nil
		}
		return true, writeAtomic(hook, []byte(want), 0o755)
	}
	// Another add-on that also starts from this script may have kept ours as its
	// "before" copy and still call it: then the bridge already starts.
	others, _ := filepath.Glob(hook + ".*")
	for _, o := range others {
		if b, err := os.ReadFile(o); err == nil && strings.Contains(string(b), bootHookMark) && strings.Contains(string(have), filepath.Base(o)) {
			return true, nil
		}
	}
	// A copy left by an install that stopped midway is the same script: go on.
	if old, err := os.ReadFile(saved); err == nil && string(old) != string(have) {
		return true, errors.New(saved + " is in the way")
	}
	info, err := os.Stat(hook)
	if err != nil {
		return true, err
	}
	if err := writeAtomic(saved, have, info.Mode().Perm()); err != nil {
		return true, err
	}
	return true, writeAtomic(hook, []byte(want), 0o755)
}

// forgetRestartsScript is the shell that undoes keepAcrossRestarts: the
// printer's own script goes back. /oem/.debug stays: other add-ons may rely on
// it, and emptying the layer would lose what they keep there.
func forgetRestartsScript(root string) string {
	hook, saved := shellQuote(root+bootHook), shellQuote(root+bootHookSaved)
	return "if [ -f " + saved + " ] && grep -q '" + bootHookMark + "' " + hook + " 2>/dev/null; then mv -f " + saved + " " + hook + "; fi\n"
}
