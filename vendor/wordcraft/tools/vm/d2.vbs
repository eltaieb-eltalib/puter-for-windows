On Error Resume Next
Set fso=CreateObject("Scripting.FileSystemObject")
Set sh=CreateObject("WScript.Shell")
Set lg=fso.CreateTextFile("C:\dump_log.txt",True)
Set w=CreateObject("Word.Application")
w.Visible=True
Set d=w.Documents.Open("C:\r.docx",False,True)
lg.WriteLine "open err=" & Err.Number & " " & Err.Description: Err.Clear
w.ActiveWindow.View.Type=3
d.Repaginate
lg.WriteLine "pages=" & d.ComputeStatistics(2) & " words=" & d.Words.Count & " fn=" & d.Footnotes.Count
Set o=fso.CreateTextFile("C:\footnotes.tsv",True,True)
o.WriteLine "idx" & vbTab & "refStart" & vbTab & "refPage" & vbTab & "notePage" & vbTab & "lines" & vbTab & "yNoteStartPt"
i=0
For Each f In d.Footnotes
 i=i+1
 Set r=f.Range
 Set s=r.Duplicate: s.Collapse 1
 o.WriteLine i & vbTab & f.Reference.Start & vbTab & f.Reference.Information(3) & vbTab & r.Information(3) & vbTab & r.ComputeStatistics(1) & vbTab & s.Information(6)
Next
o.Close
lg.WriteLine "footnotes done err=" & Err.Number: Err.Clear
n=d.Words.Count: k=0: chunk=0
Set o=fso.CreateTextFile("C:\words0.tsv",True,True)
For i=1 To n
 Set r=d.Words(i)
 Set s=r.Duplicate: s.Collapse 1
 t=Replace(Replace(Replace(Replace(Left(r.Text,12),vbTab," "),vbCr,"<P>"),vbLf," "),Chr(7),"<C>")
 o.WriteLine r.Start & vbTab & s.Information(3) & vbTab & s.Information(6) & vbTab & s.Information(5) & vbTab & t
 k=k+1
 If k=1000 Then
  o.Close: chunk=chunk+1: k=0
  Set o=fso.CreateTextFile("C:\words" & chunk & ".tsv",True,True)
  lg.WriteLine "chunk " & chunk & " i=" & i
 End If
Next
o.Close
lg.WriteLine "words done err=" & Err.Number: Err.Clear
d.Close False
w.Quit
lg.WriteLine "done"
lg.Close
Set z=fso.CreateTextFile("C:\done.txt",True): z.WriteLine "done": z.Close
