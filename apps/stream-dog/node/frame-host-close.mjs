// Restart Manager requests application shutdown without forcing termination.
export const closeHostScript = String.raw`
$ErrorActionPreference='Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
namespace HellgatoRuntime {
 public static class HostShutdown {
  [StructLayout(LayoutKind.Sequential)]
  public struct UniqueProcess {
   public uint ProcessId;
   public System.Runtime.InteropServices.ComTypes.FILETIME StartTime;
  }
  [DllImport("rstrtmgr.dll", CharSet=CharSet.Unicode)]
  static extern int RmStartSession(out uint session,uint flags,StringBuilder key);
  [DllImport("rstrtmgr.dll", CharSet=CharSet.Unicode)]
  static extern int RmRegisterResources(uint session,uint fileCount,string[] files,uint appCount,UniqueProcess[] apps,uint serviceCount,string[] services);
  [DllImport("rstrtmgr.dll")]
  static extern int RmShutdown(uint session,uint flags,IntPtr callback);
  [DllImport("rstrtmgr.dll")]
  static extern int RmEndSession(uint session);
  public static void Close(uint pid,long created) {
   uint session;
   int result=RmStartSession(out session,0,new StringBuilder(33));
   if(result!=0) throw new System.ComponentModel.Win32Exception(result);
   try {
    var process=new UniqueProcess(); process.ProcessId=pid;
    process.StartTime.dwLowDateTime=(int)created;
    process.StartTime.dwHighDateTime=(int)(created>>32);
    result=RmRegisterResources(session,0,null,1,new[]{process},0,null);
    if(result==0) result=RmShutdown(session,0,IntPtr.Zero);
    if(result!=0) throw new System.ComponentModel.Win32Exception(result);
   } finally { RmEndSession(session); }
  }
 }
}
'@
$executable=[IO.Path]::GetFullPath($env:HELLGATO_HOST_EXECUTABLE)
$targets=@(Get-Process StreamDeck -ErrorAction SilentlyContinue | Where-Object { $_.Path -and [IO.Path]::GetFullPath($_.Path) -ieq $executable })
if($targets.Count -gt 1){throw 'Multiple Stream Deck processes are running'}
foreach($target in $targets){
 try {
  [HellgatoRuntime.HostShutdown]::Close($target.Id,$target.StartTime.ToFileTime())
 } catch {
  $cause=$_.Exception.GetBaseException()
  if($cause -is [System.ComponentModel.Win32Exception]){throw "Restart Manager error $($cause.NativeErrorCode)"}
  throw
 }
 if(-not $target.WaitForExit(30000)){throw 'Stream Deck did not finish closing'}
}
`;
