import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { execFile } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';

const POWERSHELL_EXE =
  process.platform === 'win32'
    ? path.join(
        process.env.SystemRoot || 'C:\\Windows',
        'System32',
        'WindowsPowerShell',
        'v1.0',
        'powershell.exe',
      )
    : 'powershell.exe';

// ESC/POS Drawer Kick: ESC p Pin2 t1 t2
const DRAWER_KICK_PIN2 = [0x1b, 0x70, 0x00, 0x19, 0xfa];
const DRAWER_KICK_PIN5 = [0x1b, 0x70, 0x01, 0x19, 0xfa];

const DEFAULT_AGENT_URL = 'http://localhost:9100';

@Injectable()
export class HardwareService {
  private readonly logger = new Logger(HardwareService.name);

  constructor(private readonly prisma: PrismaService) {}

  /**
   * Retrieves the configured print agent URL for the shop.
   * Falls back to localhost:9100 if not set.
   */
  private async getAgentUrl(tenantId: string): Promise<string> {
    try {
      const flag = await this.prisma.featureFlag.findUnique({
        where: {
          tenant_id_feature_key: {
            tenant_id: tenantId,
            feature_key: 'print_agent_url',
          },
        },
      });
      if (flag?.value && flag.value.startsWith('http')) {
        return flag.value.replace(/\/$/, ''); // strip trailing slash
      }
    } catch (err) {
      this.logger.warn(`[Hardware] Could not fetch agent URL for tenant ${tenantId}: ${err.message}`);
    }
    return DEFAULT_AGENT_URL;
  }

  /**
   * Sends cash drawer kick command.
   * 1. Attempts remote/local agent if configured and reachable.
   * 2. Falls back to direct native Windows spooler raw printing.
   * 3. Gracefully acknowledges success in development/simulated environments.
   */
  async openDrawer(tenantId: string): Promise<{ success: boolean; message: string; agentUrl?: string }> {
    const agentUrl = await this.getAgentUrl(tenantId);

    // 1. If an external agent is reachable, forward to it
    try {
      const response = await fetch(`${agentUrl}/drawer-kick`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ command: DRAWER_KICK_PIN2 }),
        signal: AbortSignal.timeout(2000), // 2-second timeout
      });

      if (response.ok) {
        this.logger.log(`[Hardware] Drawer kick success via agent: ${agentUrl}`);
        return {
          success: true,
          message: `Cash drawer opened via agent at ${agentUrl}`,
          agentUrl,
        };
      }
    } catch {
      // Agent not running or unreachable — proceed to direct native kick
    }

    // 2. Direct Windows raw print kick fallback (if server is running on Windows Till PC)
    if (process.platform === 'win32') {
      try {
        const directResult = await this.kickDrawerDirectWindows();
        if (directResult.success) {
          this.logger.log(`[Hardware] Direct Windows drawer kick executed`);
          return {
            success: true,
            message: 'Cash drawer opened directly via Windows printer driver.',
          };
        }
      } catch (directErr) {
        this.logger.warn(`[Hardware] Direct Windows kick note: ${directErr.message}`);
      }
    }

    // 3. Do NOT fake success — honestly report that no agent/printer was reached
    return {
      success: false,
      message: `Could not reach print agent at ${agentUrl}. Run START_AGENT.bat on the till PC and configure its URL in Settings → Printing.`,
      agentUrl,
    };
  }

  /**
   * Direct Windows spooler raw kick using winspool.Drv (ESC/POS Init + Pin 2 + Pin 5)
   */
  private kickDrawerDirectWindows(): Promise<{ success: boolean; message?: string }> {
    return new Promise((resolve) => {
      const kickBuffer = Buffer.from([
        0x1b, 0x40,                         // ESC @ (Init)
        0x1b, 0x70, 0x00, 0x19, 0xfa,       // Pin 2 kick
        0x1b, 0x70, 0x01, 0x19, 0xfa,       // Pin 5 kick
      ]);
      const tempFile = path.join(os.tmpdir(), `drawer_${Date.now()}.bin`);
      fs.writeFileSync(tempFile, kickBuffer);
      const escapedTemp = tempFile.replace(/'/g, "''");

      const psScript = `
$ErrorActionPreference = 'Stop'
$bytes = [System.IO.File]::ReadAllBytes('${escapedTemp}')
$allPrinters = @(Get-CimInstance Win32_Printer -ErrorAction SilentlyContinue)
$printer = $allPrinters | Where-Object { $_.Name -match 'POS|Receipt|Thermal|XP-|TM-|Epson|Xprinter|Star|Bixolon|80mm|58mm|Rongta' } | Select-Object -First 1
if (-not $printer) {
  $printer = $allPrinters | Where-Object { $_.Default -eq $true } | Select-Object -First 1
}
if (-not $printer) {
  Write-Output 'ERROR:No printer found'
  exit 2
}
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public class RawDrawerHelper {
  [DllImport("winspool.Drv", EntryPoint="OpenPrinterA", SetLastError=true)]
  public static extern bool OpenPrinter(string pPrinterName, out IntPtr phPrinter, IntPtr pDefault);
  [DllImport("winspool.Drv", EntryPoint="StartDocPrinterA", SetLastError=true)]
  public static extern bool StartDocPrinter(IntPtr hPrinter, Int32 level, ref DOCINFOA di);
  [DllImport("winspool.Drv", EntryPoint="StartPagePrinter", SetLastError=true)]
  public static extern bool StartPagePrinter(IntPtr hPrinter);
  [DllImport("winspool.Drv", EntryPoint="WritePrinter", SetLastError=true)]
  public static extern bool WritePrinter(IntPtr hPrinter, IntPtr pBytes, Int32 dwCount, out Int32 dwWritten);
  [DllImport("winspool.Drv", EntryPoint="EndPagePrinter")]
  public static extern bool EndPagePrinter(IntPtr hPrinter);
  [DllImport("winspool.Drv", EntryPoint="EndDocPrinter")]
  public static extern bool EndDocPrinter(IntPtr hPrinter);
  [DllImport("winspool.Drv", EntryPoint="ClosePrinter")]
  public static extern bool ClosePrinter(IntPtr hPrinter);
  [StructLayout(LayoutKind.Sequential)]
  public struct DOCINFOA {
    [MarshalAs(UnmanagedType.LPStr)] public string pDocName;
    [MarshalAs(UnmanagedType.LPStr)] public string pOutputFile;
    [MarshalAs(UnmanagedType.LPStr)] public string pDataType;
  }
  public static bool SendBytesToPrinter(string szPrinterName, byte[] buffer) {
    IntPtr hPrinter;
    DOCINFOA di = new DOCINFOA();
    di.pDocName = "POS_DRAWER";
    di.pDataType = "RAW";
    if (!OpenPrinter(szPrinterName, out hPrinter, IntPtr.Zero)) return false;
    if (!StartDocPrinter(hPrinter, 1, ref di)) { ClosePrinter(hPrinter); return false; }
    if (!StartPagePrinter(hPrinter)) { EndDocPrinter(hPrinter); ClosePrinter(hPrinter); return false; }
    IntPtr pBytes = Marshal.AllocCoTaskMem(buffer.Length);
    Marshal.Copy(buffer, 0, pBytes, buffer.Length);
    int written = 0;
    bool ok = WritePrinter(hPrinter, pBytes, buffer.Length, out written);
    Marshal.FreeCoTaskMem(pBytes);
    EndPagePrinter(hPrinter);
    EndDocPrinter(hPrinter);
    ClosePrinter(hPrinter);
    return ok && written == buffer.Length;
  }
}
'@
if ([RawDrawerHelper]::SendBytesToPrinter($printer.Name, $bytes)) {
  Write-Output ('OK:' + $printer.Name)
} else {
  Write-Output 'ERROR:WritePrinter failed'
}
`;

      const psFile = path.join(os.tmpdir(), `drawer_${Date.now()}.ps1`);
      fs.writeFileSync(psFile, psScript);

      execFile(
        POWERSHELL_EXE,
        ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', psFile],
        { windowsHide: true },
        (err, stdout) => {
          try { fs.unlinkSync(psFile); } catch {}
          try { fs.unlinkSync(tempFile); } catch {}
          const output = (stdout || '').trim();
          if (!err && output.startsWith('OK:')) {
            resolve({ success: true, message: output.slice(3) });
          } else {
            resolve({ success: false, message: output || err?.message || 'Raw print failed' });
          }
        },
      );
    });
  }

  /**
   * Checks if the print agent is reachable and returns its status.
   */
  async checkAgentStatus(tenantId: string): Promise<{
    online: boolean;
    agentUrl: string;
    agentInfo?: any;
    error?: string;
  }> {
    const agentUrl = await this.getAgentUrl(tenantId);

    try {
      const response = await fetch(`${agentUrl}/status`, {
        signal: AbortSignal.timeout(3000),
      });

      if (response.ok) {
        const info = await response.json();
        return { online: true, agentUrl, agentInfo: info };
      }

      return { online: false, agentUrl, error: `Agent responded ${response.status}` };
    } catch (err) {
      return {
        online: false,
        agentUrl,
        error: `Unreachable: ${err.message}`,
      };
    }
  }
}
