package exec

import (
	"context"
	"encoding/base64"
	"encoding/binary"
	"strings"
	"testing"
	"time"
	"unicode/utf16"
)

func encoded(program string) string {
	var raw []byte
	for _, unit := range utf16.Encode([]rune(program)) {
		raw = binary.LittleEndian.AppendUint16(raw, unit)
	}
	return "powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand " + base64.StdEncoding.EncodeToString(raw)
}

func TestALongPowerShellProgramRunsAsAShortOneDoes(t *testing.T) {
	filler := strings.Repeat("# a comment that only makes the program longer\n", 220)
	for name, test := range map[string]struct {
		program, stdout, stderr string
		code                    int
	}{
		"output":                  {"$text = @'\n\"a\" 'b' %PATH% & | > ^ 中文 é\n'@\n$text", "\"a\" 'b' %PATH% & | > ^ 中文 é", "", 0},
		"first statements":        {"using namespace System.IO\nparam($name = 'b.txt')\n[Path]::Combine('a', $name)", `a\b.txt`, "", 0},
		"its own exit code":       {"function stop { exit 7 }\n'before'\nstop\n'after'", "before", "", 7},
		"an error that stops":     {"$ErrorActionPreference = 'Stop'\nthrow '出错了'", "", "出错了", 1},
		"a last statement failed": {"'before'\nGet-Item C:\\no-such-file-of-this-test", "before", "no-such-file-of-this-test", 1},
		"an earlier one failed":   {"Get-Item C:\\no-such-file-of-this-test\n'after'", "after", "no-such-file-of-this-test", 0},
		"a program it started":    {"cmd.exe /c exit 3", "", "", 1},
		"a syntax error":          {"'中文'\nif (", "", "if (", 1},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			for kind, program := range map[string]string{"short": test.program, "long": filler + test.program} {
				command := encoded(program)
				if long := len(command) > lineLimit; long != (kind == "long") {
					t.Fatal(kind, len(command))
				}
				out, err := Run(context.Background(), command, 2*time.Minute)
				if err != nil || out.ExitCode != test.code || strings.TrimSpace(out.Stdout) != test.stdout || !strings.Contains(out.Stderr, test.stderr) || (test.stderr == "" && out.Stderr != "") {
					t.Errorf("%s: %v, exit %d\nstdout %q\nstderr %q", kind, err, out.ExitCode, out.Stdout, out.Stderr)
				}
			}
		})
	}
}

func TestOtherLongCommandsGoToTheShellAsTheyAre(t *testing.T) {
	for _, command := range []string{
		"echo " + strings.Repeat("x", lineLimit),
		encoded(strings.Repeat("x", lineLimit)) + " & echo more",
		encoded("'a'\x00'b'" + strings.Repeat(" ", lineLimit)),
	} {
		line, env := commandLine(command, nil)
		if !strings.HasPrefix(line, `cmd.exe /d /s /c "`) || !strings.Contains(line, command) || env != nil {
			t.Fatal(line[:80], len(env))
		}
	}
}
