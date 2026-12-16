Set fso=CreateObject("Scripting.FileSystemObject")
fso.CopyFile "A:\simpo.ttf","C:\WINDOWS\Fonts\simpo.ttf",True
Set sh=CreateObject("WScript.Shell")
sh.RegWrite "HKLM\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Fonts\Simplified Arabic (TrueType)","simpo.ttf","REG_SZ"
fso.CopyFile "A:\r.docx","C:\r.docx",True
sh.Run "shutdown -r -f -t 3",0,False
