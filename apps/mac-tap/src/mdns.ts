/**
 * Advertises the fixed host name helix-tap.local for the Mac's primary IPv4 address with macOS's own
 * `dns-sd -P` (proxy registration), so the phone can reach the helper at an origin known in advance.
 * The registration lives exactly as long as the child process; it is replaced when the address changes.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { networkInterfaces, type NetworkInterfaceInfo } from "node:os";
import { AUDIO_TAP_HOSTNAME, AUDIO_TAP_HOTSPOT_ADDRESSES } from "@helix/conversation-sdk";

export interface LocalAddress { readonly interface: string; readonly address: string }

/** VPN tunnels, VM and sharing bridges, AirDrop and the like: addresses a phone on the local network cannot use. */
const VIRTUAL_INTERFACE = /^(lo|utun|tun|tap|ipsec|ppp|gif|stf|bridge|awdl|llw|anpi|ap|vmnet|vmenet|vnic|docker|veth|br-|virbr|tailscale|wg|zt)/;

/** Addresses the phone could reach: IPv4 on a real network interface; not loopback, link-local, VPN or bridge. */
export function localIPv4Addresses(interfaces: NodeJS.Dict<NetworkInterfaceInfo[]> = networkInterfaces()): LocalAddress[] {
  const out: LocalAddress[] = [];
  for (const [name, entries] of Object.entries(interfaces)) {
    if (VIRTUAL_INTERFACE.test(name)) continue;
    for (const entry of entries ?? []) {
      if (entry.family !== "IPv4" || entry.internal || entry.address.startsWith("169.254.")) continue;
      out.push({ interface: name, address: entry.address });
    }
  }
  return out;
}

/**
 * The address to advertise as helix-tap.local: the default-route interface's when that is a real
 * interface (with a VPN up it is a tunnel, which is skipped), else the first ordinary LAN address,
 * else a Personal Hotspot address (the plugin also dials those by number).
 */
export function primaryIPv4(addresses: readonly LocalAddress[], defaultInterface?: string): string | undefined {
  return (addresses.find(entry => entry.interface === defaultInterface)
    ?? addresses.find(entry => !AUDIO_TAP_HOTSPOT_ADDRESSES.includes(entry.address))
    ?? addresses[0])?.address;
}

export function isHotspotAddress(address: string): boolean { return AUDIO_TAP_HOTSPOT_ADDRESSES.includes(address); }

function defaultRouteInterface(): string | undefined {
  if (process.platform !== "darwin") return undefined;
  try {
    const result = spawnSync("/sbin/route", ["-n", "get", "default"], { encoding: "utf8", timeout: 2000 });
    return /interface:\s*(\S+)/.exec(result.stdout ?? "")?.[1];
  } catch { return undefined; }
}

export interface MdnsAdvertiserOptions {
  readonly port: number;
  readonly log: (message: string) => void;
  readonly pollMs?: number; // default 5000
}

export class MdnsAdvertiser {
  private child?: ChildProcess;
  private advertised?: string;
  private timer?: ReturnType<typeof setInterval>;
  constructor(private readonly options: MdnsAdvertiserOptions) {}

  get address(): string | undefined { return this.advertised; }

  start(): void {
    if (process.platform !== "darwin") { this.options.log(`mDNS: ${AUDIO_TAP_HOSTNAME} is only advertised on macOS; connect by IP address here.`); return; }
    this.refresh();
    this.timer = setInterval(() => this.refresh(), this.options.pollMs ?? 5000);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    this.unregister();
  }

  private unregister(): void {
    const child = this.child;
    this.child = undefined; this.advertised = undefined;
    if (child && child.exitCode === null) child.kill("SIGTERM"); // dns-sd withdraws the record when it exits
  }

  private refresh(): void {
    const address = primaryIPv4(localIPv4Addresses(), defaultRouteInterface());
    if (address === this.advertised && this.child?.exitCode === null) return;
    this.unregister();
    if (!address) { this.options.log("mDNS: no network address to advertise yet."); return; }
    let child: ChildProcess;
    try { child = spawn("/usr/bin/dns-sd", ["-P", "Helix Tap", "_helix-tap._tcp", "local", String(this.options.port), AUDIO_TAP_HOSTNAME, address], { stdio: "ignore" }); }
    catch { this.options.log("mDNS: dns-sd could not be started; connect by IP address."); return; }
    child.on("error", () => { if (this.child === child) { this.child = undefined; this.advertised = undefined; } });
    child.on("exit", () => { if (this.child === child) { this.child = undefined; this.advertised = undefined; } });
    this.child = child; this.advertised = address;
    this.options.log(`mDNS: ${AUDIO_TAP_HOSTNAME} -> ${address}`);
  }
}
