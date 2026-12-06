package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// A pretend U1 root: S01aoverlayfs, the stock S99input-event-daemon and the
// bridge's own script, each writing what it was asked to do into a log.
func fakeU1(t *testing.T) (root, script, log string) {
	t.Helper()
	root = t.TempDir()
	log = filepath.Join(root, "ran.log")
	script = "/etc/init.d/S99" + service
	for _, d := range []string{"etc/init.d", "oem"} {
		if err := os.MkdirAll(filepath.Join(root, d), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	write := func(path, name string) {
		body := "#!/bin/sh\necho \"" + name + " $1\" >> " + shellQuote(log) + "\n"
		if err := os.WriteFile(root+path, []byte(body), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	write(overlayScript, "overlay")
	write(bootHook, "input-event-daemon")
	write(script, "bridge")
	return root, script, log
}

func ran(t *testing.T, log string) string {
	b, _ := os.ReadFile(log)
	_ = os.Remove(log)
	return strings.TrimSpace(string(b))
}

// The printer's start-up sequence runs S99input-event-daemon start: that must
// still do what it did, then start the bridge.
func TestU1StartsTheBridgeAfterARestart(t *testing.T) {
	root, script, log := fakeU1(t)
	if needed, err := keepAcrossRestarts(root, script); !needed || err != nil {
		t.Fatalf("needed %v, %v", needed, err)
	}
	if _, err := os.Stat(root + keepLayer); err != nil {
		t.Fatal("/oem/.debug keeps /etc across restarts: ", err)
	}
	if out, err := exec.Command("sh", root+bootHook, "start").CombinedOutput(); err != nil {
		t.Fatalf("%v %s", err, out)
	}
	if got := ran(t, log); got != "input-event-daemon start\nbridge start" {
		t.Fatalf("ran %q", got)
	}
	// Stopping passes on to the printer's script only.
	mustRun(t, root+bootHook, "stop")
	if got := ran(t, log); got != "input-event-daemon stop" {
		t.Fatalf("ran %q", got)
	}

	// Installing again (after an update, or the same line twice) keeps one hook.
	if _, err := keepAcrossRestarts(root, script); err != nil {
		t.Fatal(err)
	}
	mustRun(t, root+bootHook, "start")
	if got := ran(t, log); got != "input-event-daemon start\nbridge start" {
		t.Fatalf("installed twice, ran %q", got)
	}

	// Removing the bridge puts the printer's script back.
	if out, err := exec.Command("sh", "-c", forgetRestartsScript(root)).CombinedOutput(); err != nil {
		t.Fatalf("%v %s", err, out)
	}
	mustRun(t, root+bootHook, "start")
	if got := ran(t, log); got != "input-event-daemon start" {
		t.Fatalf("after removing, ran %q", got)
	}
	if _, err := os.Stat(root + bootHookSaved); !os.IsNotExist(err) {
		t.Fatal("the saved copy is left behind")
	}
}

func TestOtherPrintersKeepTheirInitScripts(t *testing.T) {
	root := t.TempDir()
	if needed, err := keepAcrossRestarts(root, "/etc/init.d/S99"+service); needed || err != nil {
		t.Fatalf("a printer without S01aoverlayfs needs nothing: %v %v", needed, err)
	}
}

// Another add-on (HelixScreen) that starts from the same script after us keeps
// ours as its "before" copy: installing again must not wrap it a second time.
func TestU1HookSharedWithAnotherAddOn(t *testing.T) {
	root, script, log := fakeU1(t)
	if _, err := keepAcrossRestarts(root, script); err != nil {
		t.Fatal(err)
	}
	ours, err := os.ReadFile(root + bootHook)
	if err != nil {
		t.Fatal(err)
	}
	mustWrite(t, root+bootHook+".stock", string(ours))
	other := "#!/bin/sh\n" + shellQuote(root+bootHook+".stock") + " \"$@\"\necho \"other $1\" >> " + shellQuote(log) + "\n"
	mustWrite(t, root+bootHook, other)
	if _, err := keepAcrossRestarts(root, script); err != nil {
		t.Fatal(err)
	}
	mustRun(t, root+bootHook, "start")
	if got := ran(t, log); got != "input-event-daemon start\nbridge start\nother start" {
		t.Fatalf("ran %q", got)
	}
}

func TestU1RemoveScriptPutsTheHookBack(t *testing.T) {
	p := printerPlanFor(printerEnv{dataDir: "/home/lava/printer_data", kind: initSysV})
	if s := p.removeScript(); !strings.Contains(s, "mv -f "+bootHookSaved+" "+bootHook) {
		t.Fatalf("remove script:\n%s", s)
	}
	if s := printerPlanFor(printerEnv{dataDir: "/home/pi/printer_data", kind: initSystemd}).removeScript(); strings.Contains(s, bootHook) {
		t.Fatal("systemd printers have no hook")
	}
}

func mustWrite(t *testing.T, path, content string) {
	t.Helper()
	if err := os.WriteFile(path, []byte(content), 0o755); err != nil {
		t.Fatal(err)
	}
}

func mustRun(t *testing.T, script, arg string) {
	t.Helper()
	if out, err := exec.Command("sh", script, arg).CombinedOutput(); err != nil {
		t.Fatalf("%s %s: %v %s", script, arg, err, out)
	}
}

// An install cut off after copying the printer's script finishes next time.
func TestU1InstallCutOffMidway(t *testing.T) {
	root, script, log := fakeU1(t)
	stock, _ := os.ReadFile(root + bootHook)
	mustWrite(t, root+bootHookSaved, string(stock))
	if _, err := keepAcrossRestarts(root, script); err != nil {
		t.Fatal(err)
	}
	mustRun(t, root+bootHook, "start")
	if got := ran(t, log); got != "input-event-daemon start\nbridge start" {
		t.Fatalf("ran %q", got)
	}
}

// Our hook without the printer's own script behind it is reported, not accepted.
func TestU1HookWithoutTheSavedScript(t *testing.T) {
	root, script, _ := fakeU1(t)
	if _, err := keepAcrossRestarts(root, script); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(root + bootHookSaved); err != nil {
		t.Fatal(err)
	}
	if _, err := keepAcrossRestarts(root, script); err == nil {
		t.Fatal("a hook whose saved script is gone must be reported")
	}
}

// A copy of our hook that the live script no longer calls (another add-on put
// the printer's script back) doesn't count: the bridge hooks in again.
func TestU1StaleCopyOfOurHook(t *testing.T) {
	root, script, log := fakeU1(t)
	if _, err := keepAcrossRestarts(root, script); err != nil {
		t.Fatal(err)
	}
	ours, _ := os.ReadFile(root + bootHook)
	stock, _ := os.ReadFile(root + bootHookSaved)
	mustWrite(t, root+bootHook+".stock", string(ours))
	mustWrite(t, root+bootHook, string(stock))
	if err := os.Remove(root + bootHookSaved); err != nil {
		t.Fatal(err)
	}
	if _, err := keepAcrossRestarts(root, script); err != nil {
		t.Fatal(err)
	}
	mustRun(t, root+bootHook, "start")
	if got := ran(t, log); got != "input-event-daemon start\nbridge start" {
		t.Fatalf("ran %q", got)
	}
}
