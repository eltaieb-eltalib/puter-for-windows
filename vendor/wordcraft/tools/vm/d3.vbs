On Error Resume Next
Set fso=CreateObject("Scripting.FileSystemObject")
Set w=CreateObject("Word.Application")
w.Visible=True
w.DisplayAlerts=0
Set d=w.Documents.Open("C:\r.docx",False,True)
w.ActiveWindow.View.Type=3
w.ActiveWindow.DocumentMap=False
w.ScreenUpdating=False
d.Repaginate
n=d.Paragraphs.Count
Set lg=fso.CreateTextFile("C:\plog.txt",True)
lg.WriteLine "paras=" & n & " pages=" & d.ComputeStatistics(2)
lg.Close
chunk=0: k=0
Set o=fso.CreateTextFile("C:\paras0.tsv",True,True)
For i=1 To n
 Set r=d.Paragraphs(i).Range
 Set s=r.Duplicate: s.Collapse 1
 Set e=r.Duplicate: e.Collapse 0: e.Move 1,-1
 t=Left(r.Text,30): t=Replace(Replace(Replace(Replace(Replace(t,vbTab," "),vbCr," "),vbLf," "),Chr(7)," "),Chr(12)," ")
 o.WriteLine i & vbTab & r.Start & vbTab & s.Information(3) & vbTab & s.Information(6) & vbTab & e.Information(3) & vbTab & e.Information(6) & vbTab & r.ComputeStatistics(1) & vbTab & r.Information(12) & vbTab & t
 k=k+1
 If k=100 Then
  o.Close: chunk=chunk+1: k=0
  Set o=fso.CreateTextFile("C:\paras" & chunk & ".tsv",True,True)
 End If
Next
o.Close
Set z=fso.CreateTextFile("C:\pdone.txt",True): z.WriteLine "done": z.Close
