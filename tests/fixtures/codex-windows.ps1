# Simulate the two unowned, captioned Chromium windows without launching a user profile.
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class TestWindows {
  delegate IntPtr WindowProc(IntPtr hwnd, uint msg, IntPtr w, IntPtr l);
  static readonly WindowProc proc = DefWindowProc;
  [StructLayout(LayoutKind.Sequential)]
  struct WndClass {
    public uint style;
    public WindowProc callback;
    public int classExtra, windowExtra;
    public IntPtr instance, icon, cursor, background;
    public string menu, name;
  }
  [DllImport("user32.dll")] static extern ushort RegisterClass(ref WndClass cls);
  [DllImport("user32.dll")] static extern IntPtr DefWindowProc(IntPtr hwnd, uint msg, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] static extern IntPtr CreateWindowEx(int ex, string cls, string title,
    int style, int x, int y, int w, int h, IntPtr parent, IntPtr menu, IntPtr instance, IntPtr param);
  public static IntPtr Create(string cls, string title) {
    var wc = new WndClass { name = cls, callback = proc };
    if (RegisterClass(ref wc) == 0) throw new Exception("RegisterClass failed");
    var z = IntPtr.Zero;
    var hwnd = CreateWindowEx(0, cls, title, 0x00CF0000, -8000, -8000, 800, 600, z, z, z, z);
    if (hwnd == z) throw new Exception("CreateWindowEx failed");
    return hwnd;
  }
}
"@
$helper = [TestWindows]::Create('Chrome_WidgetWin_0', '')
$main = if ($args[0] -eq 'helper-only') { 0 } else { [TestWindows]::Create('Chrome_WidgetWin_1', 'ChatGPT') }
[Console]::WriteLine("$helper $main")
[Windows.Forms.Application]::Run()
