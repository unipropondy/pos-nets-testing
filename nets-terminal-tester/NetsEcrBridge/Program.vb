'==========================================================================
'  NetsEcrBridge
'  ------------------------------------------------------------------
'  A console app that owns ECR3_API.dll and exposes it over HTTP on
'  localhost, so a React page can drive the NETS terminal.
'
'  Why this exists at all: ECR3_API.dll is a .NET Framework assembly.
'  Node cannot load it (edge-js is unmaintained and does not build on
'  current Node) and a browser certainly cannot. So the DLL stays in .NET
'  and the UI talks to it over HTTP. This process is the only thing that
'  ever touches the terminal.
'
'  It uses a raw TcpListener rather than HttpListener on purpose:
'  HttpListener needs a URL ACL registered with netsh before a non admin
'  account may bind a prefix, which is a bad first experience for a test
'  tool. A TcpListener on 127.0.0.1 needs nothing.
'
'    NetsEcrBridge.exe            listens on 8787
'    NetsEcrBridge.exe 9000       listens on 9000
'
'  Endpoints (all JSON):
'    GET  /api/health
'    GET  /api/describe                  what this SDK build exposes
'    POST /api/logon                     connect / logon
'    POST /api/reset                     reset the sequence number
'    POST /api/payment  {amount, ref}    NETS debit
'    POST /api/qr       {amount, ref}    NETS QR
'==========================================================================
Imports System.Net
Imports System.Net.Sockets
Imports System.Text
Imports Newtonsoft.Json

Module Program

    Private _port As Integer = 8787

    Sub Main(ByVal args As String())
        If args IsNot Nothing AndAlso args.Length > 0 AndAlso IsNumeric(args(0)) Then
            _port = CInt(args(0))
        End If

        Console.Title = "NETS ECR3 bridge - port " & _port
        Banner()

        Dim listener As TcpListener = Nothing
        Try
            listener = New TcpListener(IPAddress.Loopback, _port)
            listener.Start()
        Catch ex As Exception
            Console.ForegroundColor = ConsoleColor.Red
            Console.WriteLine("Could not listen on 127.0.0.1:" & _port & " - " & ex.Message)
            Console.WriteLine("Another copy may already be running. Try: NetsEcrBridge.exe 8788")
            Console.ResetColor()
            Console.WriteLine("Press any key.")
            Console.ReadKey()
            Exit Sub
        End Try

        Dim url As String = "http://127.0.0.1:" & _port & "/"
        Console.WriteLine("Listening on " & url & "   (Ctrl+C to stop)")

        '  When the page has been published beside the exe this is the whole
        '  application, so open it. Pass "nobrowser" to suppress that.
        Dim wantBrowser As Boolean = True
        If args IsNot Nothing Then
            For Each a As String In args
                If String.Compare(a, "nobrowser", True) = 0 Then wantBrowser = False
            Next
        End If

        If IO.Directory.Exists(WwwRoot()) Then
            Console.WriteLine("Serving the page from " & WwwRoot())
            If wantBrowser Then
                Try
                    Process.Start(url)
                Catch ex As Exception
                    Console.WriteLine("Could not open a browser (" & ex.Message & ") - open " & url & " yourself.")
                End Try
            End If
        Else
            Console.WriteLine("No wwwroot folder here, so this is API only.")
            Console.WriteLine("Run the React app with 'npm run dev', or publish it into wwwroot.")
        End If
        Console.WriteLine()

        While True
            Dim client As TcpClient = Nothing
            Try
                client = listener.AcceptTcpClient()
                '  One short lived thread per request. The terminal calls
                '  themselves are serialised inside EcrService.
                Dim t As New Threading.Thread(Sub() Serve(client))
                t.IsBackground = True
                t.Start()
            Catch ex As Exception
                Console.WriteLine("accept failed: " & ex.Message)
                Try
                    If client IsNot Nothing Then client.Close()
                Catch
                End Try
            End Try
        End While
    End Sub

    '======================================================================
    Private Sub Banner()
        Console.WriteLine("====================================================")
        Console.WriteLine("  NETS ECR3 bridge")
        Console.WriteLine("====================================================")
        Try
            Dim asm = GetType(ECR3_API.ECR3_API_Main).Assembly
            Console.WriteLine("  ECR3_API : " & asm.GetName().Version.ToString())
            Console.WriteLine("  from     : " & asm.Location)
        Catch ex As Exception
            Console.ForegroundColor = ConsoleColor.Red
            Console.WriteLine("  ECR3_API.dll did not load: " & ex.Message)
            Console.WriteLine("  Copy ECR3_API.dll, NetsECR.dll, Newtonsoft.Json.dll and")
            Console.WriteLine("  log4net.dll next to this exe, and keep the ECR folder")
            Console.WriteLine("  with Config.xml beside it too.")
            Console.ResetColor()
        End Try
        Console.WriteLine("  process  : " & If(IntPtr.Size = 8, "64-bit", "32-bit"))
        Console.WriteLine()
    End Sub

    '======================================================================
    '  One request
    '======================================================================
    Private Sub Serve(ByVal client As TcpClient)
        Try
            Using client
                client.ReceiveTimeout = 15000
                client.SendTimeout = 180000          ' a payment can hold the line
                Using ns As NetworkStream = client.GetStream()

                    Dim head As String = ReadHeaders(ns)
                    If head = "" Then Exit Sub

                    Dim lines() As String = head.Split(New String() {vbCrLf}, StringSplitOptions.None)
                    Dim parts() As String = lines(0).Split(" "c)
                    If parts.Length < 2 Then Exit Sub

                    Dim verb As String = parts(0).ToUpper()
                    Dim path As String = parts(1)
                    Dim q As Integer = path.IndexOf("?"c)
                    If q >= 0 Then path = path.Substring(0, q)

                    '---- CORS preflight, so the Vite dev server can call us
                    If verb = "OPTIONS" Then
                        Send(ns, 204, "", "text/plain")
                        Exit Sub
                    End If

                    '---- the React page, when it has been published here ----
                    If Not path.StartsWith("/api", StringComparison.OrdinalIgnoreCase) Then
                        ServeStatic(ns, path)
                        Exit Sub
                    End If

                    Console.WriteLine("[HTTP_REQUEST_RECEIVED] {0} {1} {2}", Now.ToString("yyyy-MM-dd HH:mm:ss.fff"), verb, path)

                    Dim body As String = ReadBody(ns, lines)
                    Dim reply As Object = Route(verb, path, body)

                    If reply Is Nothing Then
                        Dim errJson As String = JsonConvert.SerializeObject(New With {.error = "no such endpoint: " & path})
                        Console.WriteLine("[HTTP_RESPONSE_SENT] {0} Status=404 {1} {2} Body={3}", Now.ToString("yyyy-MM-dd HH:mm:ss.fff"), verb, path, errJson)
                        Send(ns, 404, errJson, "application/json")
                    Else
                        Dim okJson As String = JsonConvert.SerializeObject(reply)
                        Console.WriteLine("[HTTP_RESPONSE_SENT] {0} Status=200 {1} {2} Body={3}", Now.ToString("yyyy-MM-dd HH:mm:ss.fff"), verb, path, okJson)
                        Send(ns, 200, okJson, "application/json")
                    End If
                End Using
            End Using
        Catch ex As Exception
            Console.WriteLine("request failed: " & ex.Message)
        End Try
    End Sub

    Private Function Route(ByVal verb As String, ByVal path As String, ByVal body As String) As Object
        Select Case path.ToLower().TrimEnd("/"c)

            Case "/api/health", "/api", ""
                Return New With {
                    .ok = True,
                    .service = "NetsEcrBridge",
                    .port = _port,
                    .bits = If(IntPtr.Size = 8, 64, 32),
                    .time = Now.ToString("yyyy-MM-dd HH:mm:ss"),
                    .ecr3 = SafeVersion()
                }

            Case "/api/describe"
                Return EcrService.Describe()

            Case "/api/logon", "/api/connect"
                Return EcrService.Logon()

            Case "/api/reset"
                Return EcrService.ResetSequence()

            Case "/api/payment"
                Dim req As PayRequest = ParsePay(body)
                Return EcrService.Pay(req.amount,
                                      If(Trim(req.paymode & "") = "", "NETS", req.paymode),
                                      req.reference, req.messageCode, req.transactionType)

            Case "/api/qr"
                Dim req As PayRequest = ParsePay(body)
                Return EcrService.Pay(req.amount, "NETSQR", req.reference,
                                      req.messageCode, req.transactionType)

        End Select
        Return Nothing
    End Function

    Public Class PayRequest
        Public Property amount As Decimal = 0D
        Public Property paymode As String = ""
        Public Property reference As String = ""
        '  0 / "" mean use the built in table.
        Public Property messageCode As Integer = 0
        Public Property transactionType As String = ""
    End Class

    Private Function ParsePay(ByVal body As String) As PayRequest
        Try
            If Trim(body & "") <> "" Then
                Dim r As PayRequest = JsonConvert.DeserializeObject(Of PayRequest)(body)
                If r IsNot Nothing Then Return r
            End If
        Catch
        End Try
        Return New PayRequest()
    End Function

    Private Function SafeVersion() As String
        Try
            Return GetType(ECR3_API.ECR3_API_Main).Assembly.GetName().Version.ToString()
        Catch ex As Exception
            Return "not loaded: " & ex.Message
        End Try
    End Function

    '======================================================================
    '  The React page, served from wwwroot next to the exe
    '  ------------------------------------------------------------------
    '  This is what makes a customer PC need nothing but this folder: no
    '  Node, no Visual Studio, no second window. Run publish.cmd on your
    '  own machine and the built page lands in wwwroot; from then on the
    '  page and the API are the same origin, so the Vite proxy and CORS
    '  stop mattering too.
    '======================================================================
    Private Function WwwRoot() As String
        Return IO.Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "wwwroot")
    End Function

    Private Sub ServeStatic(ByVal ns As NetworkStream, ByVal path As String)
        Dim root As String = WwwRoot()

        If Not IO.Directory.Exists(root) Then
            Send(ns, 404,
                 "<html><body style=""font-family:sans-serif;padding:40px;max-width:640px"">" &
                 "<h2>Bridge is running</h2>" &
                 "<p>The API is live on this port, but the page has not been published here.</p>" &
                 "<p>Either run the React app separately with <code>npm run dev</code>, or run " &
                 "<code>publish.cmd</code> on your build machine to put the built page in a " &
                 "<code>wwwroot</code> folder beside NetsEcrBridge.exe.</p>" &
                 "<p>Try <a href=""/api/health"">/api/health</a>.</p></body></html>",
                 "text/html")
            Exit Sub
        End If

        Dim rel As String = path.TrimStart("/"c).Replace("/"c, IO.Path.DirectorySeparatorChar)
        If rel = "" Then rel = "index.html"

        Dim full As String = IO.Path.GetFullPath(IO.Path.Combine(root, rel))

        '  Never serve anything outside wwwroot, whatever the URL asks for.
        If Not full.StartsWith(IO.Path.GetFullPath(root), StringComparison.OrdinalIgnoreCase) Then
            Send(ns, 404, "not found", "text/plain")
            Exit Sub
        End If

        '  A single page app: anything that is not a real file is the page.
        If Not IO.File.Exists(full) Then
            full = IO.Path.Combine(root, "index.html")
            If Not IO.File.Exists(full) Then
                Send(ns, 404, "not found", "text/plain")
                Exit Sub
            End If
        End If

        Try
            Dim bytes() As Byte = IO.File.ReadAllBytes(full)
            SendBytes(ns, 200, bytes, MimeFor(full))
        Catch ex As Exception
            Send(ns, 404, "could not read " & path & ": " & ex.Message, "text/plain")
        End Try
    End Sub

    Private Function MimeFor(ByVal file As String) As String
        Select Case IO.Path.GetExtension(file).ToLower()
            Case ".html", ".htm" : Return "text/html"
            Case ".js", ".mjs" : Return "text/javascript"
            Case ".css" : Return "text/css"
            Case ".json", ".map" : Return "application/json"
            Case ".svg" : Return "image/svg+xml"
            Case ".png" : Return "image/png"
            Case ".jpg", ".jpeg" : Return "image/jpeg"
            Case ".ico" : Return "image/x-icon"
            Case ".woff" : Return "font/woff"
            Case ".woff2" : Return "font/woff2"
            Case Else : Return "application/octet-stream"
        End Select
    End Function

    '======================================================================
    '  Minimal HTTP
    '======================================================================
    Private Function ReadHeaders(ByVal ns As NetworkStream) As String
        Dim sb As New StringBuilder()
        Dim b(0) As Byte
        Dim guard As Integer = 0
        While sb.Length < 32768 AndAlso guard < 200000
            guard += 1
            Dim n As Integer = ns.Read(b, 0, 1)
            If n <= 0 Then Exit While
            sb.Append(ChrW(b(0)))
            If sb.Length >= 4 AndAlso sb.ToString(sb.Length - 4, 4) = vbCrLf & vbCrLf Then Exit While
        End While
        Return sb.ToString()
    End Function

    Private Function ReadBody(ByVal ns As NetworkStream, ByVal headerLines() As String) As String
        Dim len As Integer = 0
        For Each l As String In headerLines
            If l.ToLower().StartsWith("content-length:") Then
                Integer.TryParse(l.Substring(15).Trim(), len)
                Exit For
            End If
        Next
        If len <= 0 Then Return ""

        Dim buf(len - 1) As Byte
        Dim got As Integer = 0
        While got < len
            Dim n As Integer = ns.Read(buf, got, len - got)
            If n <= 0 Then Exit While
            got += n
        End While
        Return Encoding.UTF8.GetString(buf, 0, got)
    End Function

    Private Sub Send(ByVal ns As NetworkStream, ByVal code As Integer,
                     ByVal body As String, ByVal contentType As String)
        SendBytes(ns, code, Encoding.UTF8.GetBytes(If(body, "")), contentType)
    End Sub

    Private Sub SendBytes(ByVal ns As NetworkStream, ByVal code As Integer,
                          ByVal payload() As Byte, ByVal contentType As String)
        Dim sb As New StringBuilder()
        sb.Append("HTTP/1.1 ").Append(code).Append(" ").Append(Reason(code)).Append(vbCrLf)
        sb.Append("Content-Type: ").Append(contentType).Append("; charset=utf-8").Append(vbCrLf)
        sb.Append("Content-Length: ").Append(payload.Length).Append(vbCrLf)
        '  The React page is served from a different origin in development.
        sb.Append("Access-Control-Allow-Origin: *").Append(vbCrLf)
        sb.Append("Access-Control-Allow-Headers: Content-Type").Append(vbCrLf)
        sb.Append("Access-Control-Allow-Methods: GET, POST, OPTIONS").Append(vbCrLf)
        sb.Append("Cache-Control: no-store").Append(vbCrLf)
        sb.Append("Connection: close").Append(vbCrLf)
        sb.Append(vbCrLf)

        Dim head() As Byte = Encoding.ASCII.GetBytes(sb.ToString())
        ns.Write(head, 0, head.Length)
        If payload.Length > 0 Then ns.Write(payload, 0, payload.Length)
        ns.Flush()
    End Sub

    Private Function Reason(ByVal code As Integer) As String
        Select Case code
            Case 200 : Return "OK"
            Case 204 : Return "No Content"
            Case 404 : Return "Not Found"
            Case Else : Return "Error"
        End Select
    End Function

End Module
