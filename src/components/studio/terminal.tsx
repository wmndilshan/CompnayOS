import { useEffect, useRef, useState } from "react";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal as Xterm } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { Box } from "@cloudscape-design/components";
import { getTerminalOutput, postTerminalInput } from "@/lib/os/fns";

/** One terminal of the worker. It lives there: leaving this page, a lost
 *  connection or a restarted server only interrupts the view. */
export function Terminal({ id, writable, label }: { id: string; writable: boolean; label: string }) {
  const place = useRef<HTMLDivElement>(null);
  const [note, setNote] = useState<string | null>(null);

  useEffect(() => {
    const screen = new Xterm({ convertEol: false, cursorBlink: writable, disableStdin: !writable, fontSize: 13, scrollback: 5_000, screenReaderMode: true });
    const fit = new FitAddon();
    screen.loadAddon(fit);
    screen.open(place.current!);
    if (writable) fit.fit();
    let left = false;
    const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

    // Keys go out in order, those typed meanwhile together.
    let typed = "";
    let size: { cols: number; rows: number } | undefined = writable ? { cols: screen.cols, rows: screen.rows } : undefined;
    let sending = false;
    const send = async () => {
      if (sending) return;
      sending = true;
      while ((typed || size) && !left) {
        const data = { id, text: typed.slice(0, 32_000) || undefined, size };
        typed = typed.slice(32_000);
        size = undefined;
        await postTerminalInput({ data }).catch((error: Error) => setNote(`Not sent: ${error.message}`));
      }
      sending = false;
    };
    if (writable) {
      screen.onData((text) => ((typed += text), void send()));
      screen.onResize((to) => ((size = to), void send()));
      void send();
      screen.focus();
    }

    const show = async () => {
      for (let from = 0; !left; ) {
        try {
          const part = await getTerminalOutput({ data: { id, from, waitMs: 20_000 } });
          if (left) return;
          setNote(null);
          if (part.from > from && from) screen.write("\r\n[output that was not read in time is missing here]\r\n");
          from = part.to;
          screen.write(Uint8Array.from(atob(part.data), (c) => c.charCodeAt(0)));
          if (part.closed) {
            screen.options.disableStdin = true;
            return setNote(part.outcome ?? "This terminal has ended.");
          }
        } catch {
          setNote("No connection. Trying again…");
          await pause(1_500);
        }
      }
    };
    void show();
    const resized = new ResizeObserver(() => writable && place.current?.offsetParent && fit.fit());
    resized.observe(place.current!);
    return () => {
      left = true;
      resized.disconnect();
      screen.dispose();
    };
  }, [id, writable]);

  return (
    <div>
      <div ref={place} role="group" aria-label={label} style={{ height: 300, background: "#000", padding: 4, overflowX: "auto" }} />
      <div aria-live="polite">{note ? <Box color="text-body-secondary">{note}</Box> : null}</div>
    </div>
  );
}
