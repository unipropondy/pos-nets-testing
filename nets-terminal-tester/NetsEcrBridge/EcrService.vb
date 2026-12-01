'==========================================================================
'  EcrService
'  ------------------------------------------------------------------
'  Everything that touches the NETS terminal. One class, one lock.
'
'  A payment terminal is a single session device: two overlapping ECR
'  conversations do not give you two results, they give you one corrupted
'  one and a sequence number the terminal no longer agrees with. The React
'  page can fire whatever it likes - every call queues here behind
'  _terminalLock and runs one at a time.
'
'  Payment and reset are early bound, built from the shapes that are
'  already proven in the live kiosk. Logon is reached by reflection,
'  because its data class and its Process_Logon signature are not used
'  anywhere in the kiosk and guessing them at compile time would stop the
'  whole tool building. /api/describe prints what the SDK on this machine
'  actually exposes.
'==========================================================================
Imports System.Reflection
Imports ECR3MESSAGE
Imports ECR3_API
Imports ECR3_API.Classes
Imports Newtonsoft.Json

Public Class EcrService

    Private Shared ReadOnly _terminalLock As New Object()
    Private Shared _seq As UInteger = 1UI

    '======================================================================
    '  Result carried back to the browser
    '======================================================================
    Public Class EcrResult
        Public Property ok As Boolean = False
        Public Property operation As String = ""
        Public Property outcome As String = "UNKNOWN"   ' APPROVED / DECLINED / UNKNOWN / ERROR
        Public Property message As String = ""
        Public Property approvalCode As String = ""
        Public Property hostCode As String = ""
        Public Property rrn As String = ""
        Public Property stan As String = ""
        Public Property batch As String = ""
        Public Property tid As String = ""
        Public Property mid As String = ""
        Public Property cardName As String = ""
        Public Property merchantRef As String = ""
        Public Property sentJson As String = ""
        Public Property replyJson As String = ""
        Public Property fields As New Dictionary(Of String, String)
        Public Property messageCode As Integer = 0
        Public Property transactionType As String = ""
        Public Property elapsedMs As Long = 0
        Public Property startedAt As String = ""
    End Class

    '======================================================================
    '  1. CONNECT  (logon)
    '======================================================================
    Public Shared Function Logon() As EcrResult
        Dim r As New EcrResult With {.operation = "logon"}
        Dim sw As Stopwatch = Stopwatch.StartNew()
        r.startedAt = Now.ToString("yyyy-MM-dd HH:mm:ss")

        SyncLock _terminalLock
            Try
                '---- build the logon payload --------------------------------
                Dim t As Type = FindType("CLS_Interface_ECR3_Data_Logon")
                If t Is Nothing Then
                    r.outcome = "ERROR"
                    r.message = "CLS_Interface_ECR3_Data_Logon is not in this build of ECR3_API.dll. " &
                                "Call /api/describe to see what is."
                    Return r
                End If

                Dim seq As UInteger = NextSeq()
                Dim data As Object = Activator.CreateInstance(t)
                SetIfPresent(data, "man_1_MessageType", CInt(message_type.MSG_TYPE_DEVICE))
                SetIfPresent(data, "man_2_MessageCode", DeviceCode("MSG_CODE_DEVICE_LOGON", 1))
                '  Field numbering differs between SDK builds; whichever of
                '  these exists gets the sequence, the rest are ignored.
                SetIfPresent(data, "man_3_MessageSequence", seq)
                SetIfPresent(data, "man_4_MessageSequence", seq)

                r.sentJson = CallToJson(data)

                '---- Process_Logon, whatever its arity turns out to be ------
                Dim reply As String = ""
                Dim ok As Boolean = InvokeFlexible("Process_Logon", r.sentJson, reply)
                r.replyJson = reply

                ReadReply(r, reply)
                If r.outcome = "UNKNOWN" AndAlso ok Then
                    r.outcome = "APPROVED"
                    If r.message = "" Then r.message = "Terminal answered the logon."
                End If
                r.ok = (r.outcome = "APPROVED")

            Catch ex As Exception
                Fail(r, ex)
            Finally
                sw.Stop()
                r.elapsedMs = sw.ElapsedMilliseconds
            End Try
        End SyncLock

        Log(r)
        Return r
    End Function

    '======================================================================
    '  2. RESET  (sequence number)
    '======================================================================
    Public Shared Function ResetSequence() As EcrResult
        Dim r As New EcrResult With {.operation = "reset"}
        Dim sw As Stopwatch = Stopwatch.StartNew()
        r.startedAt = Now.ToString("yyyy-MM-dd HH:mm:ss")

        SyncLock _terminalLock
            Try
                '  4294967295 is the sentinel the terminal expects here, not
                '  the next sequence number - the same value the live kiosk
                '  sends from its Manage screen.
                Dim data As New CLS_Interface_ECR3_Data_ResetSequenceNumber() With {
                    .man_1_MessageType = message_type.MSG_TYPE_DEVICE,
                    .man_2_MessageCode = CInt(Math.Truncate(message_code_device.MSG_CODE_DEVICE_RESET_SEQUENCE_NUMBER)),
                    .man_3_MessageSequence = 4294967295UI
                }

                r.sentJson = data.ToJSON()

                Dim api As New ECR3_API_Main(True)
                Dim ok As Boolean = api.Process_Reset_Sequence_Number(r.sentJson)

                r.ok = ok
                r.outcome = If(ok, "APPROVED", "DECLINED")
                r.message = If(ok, "Sequence number reset.", "The terminal refused the reset.")
                _seq = 1UI

            Catch ex As Exception
                Fail(r, ex)
            Finally
                sw.Stop()
                r.elapsedMs = sw.ElapsedMilliseconds
            End Try
        End SyncLock

        Log(r)
        Return r
    End Function

    '======================================================================
    '  3. SEND VALUE  (NETS debit)        4. NETS QR
    '======================================================================
    '  nCodeOverride and sTypeOverride let the page try a different ECR
    '  message code or transaction type without a rebuild. This SDK has no
    '  MSG_CODE_PAYMENT_QR at all - only a TRANS_TYPE_NETSQR - so which
    '  code actually drives NETS QR has to be established against a real
    '  terminal, which is what a test tool is for.
    '  0 and "" mean "use the normal table".
    Public Shared Function Pay(ByVal dAmount As Decimal,
                               ByVal sPayMode As String,
                               ByVal sRef As String,
                               Optional ByVal nCodeOverride As Integer = 0,
                               Optional ByVal sTypeOverride As String = "") As EcrResult

        Dim isQr As Boolean = (UCase(Trim(sPayMode & "")) = "NETSQR")
        Dim r As New EcrResult With {.operation = If(isQr, "qr", "payment")}
        Dim sw As Stopwatch = Stopwatch.StartNew()
        r.startedAt = Now.ToString("yyyy-MM-dd HH:mm:ss")

        If Trim(sRef & "") = "" Then sRef = "TEST" & Format(Now, "yyMMddHHmmss")
        If sRef.Length > 12 Then sRef = Right(sRef, 12)
        r.merchantRef = sRef

        SyncLock _terminalLock
            Try
                If dAmount <= 0D Then
                    r.outcome = "ERROR"
                    r.message = "Amount must be more than zero."
                    Return r
                End If

                '  Amount goes in cents as a whole number. Decimal keeps its
                '  scale in VB, so 2.9D * 100D is 290.0 and its ToString is
                '  "290.0", which the SDK's Int32.Parse rejects. Round to a
                '  Long first - this bit has bitten the kiosk before.
                Dim cents As Long = Convert.ToInt64(Math.Round(dAmount * 100D, 0, MidpointRounding.AwayFromZero))

                Dim nCode As Integer = If(nCodeOverride > 0, nCodeOverride, PaymentCode(sPayMode))
                Dim sType As String = Trim(sTypeOverride & "")
                '  NETS QR is the ordinary payment message (code 2) with the
                '  transaction type switched - confirmed against the real
                '  terminal. There is no separate QR message code; the 11 in
                '  the POS table drove the terminal into its standalone flow,
                '  which is why it asked for an invoice number instead of
                '  showing a QR.
                '  NETSQR in capitals: it has to match the SDK's own
                '  TRANS_TYPE_NETSQR literal exactly.
                If sType = "" Then sType = If(isQr, "NETSQR", sPayMode)

                r.messageCode = nCode
                r.transactionType = sType

                Dim data As New CLS_Interface_ECR3_Data_Payment() With {
                    .man_1_MessageType = message_type.MSG_TYPE_PAYMENT,
                    .man_2_MessageCode = nCode,
                    .man_3_Amount = cents,
                    .man_4_TransactionType = sType,
                    .opt_5_MerchantReferenceNumber = sRef,
                    .man_6_MessageSequence = NextSeq(),
                    .opt_7_ReceiptRequired = 1
                }

                r.sentJson = data.ToJSON()
                Console.WriteLine("[ECR3_PAYMENT_REQUEST] {0} Amount={1}, Mode={2}, MessageCode={3}, TxType={4}, Reference={5}",
                                  Now.ToString("yyyy-MM-dd HH:mm:ss.fff"), dAmount, sPayMode, nCode, sType, sRef)
                Console.WriteLine("[ECR3_SDK_CALL_STARTED] {0} Reference={1}, Seq={2}",
                                  Now.ToString("yyyy-MM-dd HH:mm:ss.fff"), sRef, data.man_6_MessageSequence)

                Dim reply As String = String.Empty
                Dim api As New ECR3_API_Main(False)
                Dim sent As Boolean = api.Process_Payment(r.sentJson, reply)
                r.replyJson = Trim(reply & "")

                ReadReply(r, r.replyJson)

                '  Same three way reading as the kiosk: no readable answer is
                '  UNKNOWN, never DECLINED. On a test rig that distinction is
                '  the whole point - it tells you whether you are looking at
                '  a refusal or at a broken link.
                If r.replyJson = "" Then
                    r.outcome = "UNKNOWN"
                    If r.message = "" Then
                        r.message = "No reply from the terminal" &
                                    If(sent, "", " (Process_Payment returned False)") & "."
                    End If
                End If
                r.ok = (r.outcome = "APPROVED")
                Console.WriteLine("[ECR3_SDK_RESPONSE] {0} Reference={1}, Outcome={2}, ResponseCode={3}, ApprovalCode={4}, ElapsedMs={5}, Message={6}",
                                  Now.ToString("yyyy-MM-dd HH:mm:ss.fff"), r.merchantRef, r.outcome, r.hostCode, r.approvalCode, sw.ElapsedMilliseconds, r.message)

            Catch ex As Exception
                Fail(r, ex)
            Finally
                sw.Stop()
                r.elapsedMs = sw.ElapsedMilliseconds
            End Try
        End SyncLock

        Log(r)
        Return r
    End Function

    '======================================================================
    '  What this machine's SDK actually offers
    '======================================================================
    Public Shared Function Describe() As Object
        Dim types As New List(Of Object)
        Dim enums As New List(Of Object)
        Dim methods As New List(Of String)

        Try
            Dim asm As Assembly = GetType(ECR3_API_Main).Assembly

            For Each m As MethodInfo In GetType(ECR3_API_Main).GetMethods(BindingFlags.Public Or BindingFlags.Instance)
                If Not m.Name.StartsWith("Process_") Then Continue For
                Dim ps As New List(Of String)
                For Each p As ParameterInfo In m.GetParameters()
                    ps.Add(p.ParameterType.Name & If(p.ParameterType.IsByRef, " ByRef", "") & " " & p.Name)
                Next
                methods.Add(m.Name & "(" & String.Join(", ", ps) & ") As " & m.ReturnType.Name)
            Next

            For Each t As Type In asm.GetTypes()
                If t.Name.StartsWith("CLS_Interface_ECR3") Then
                    Dim props As New List(Of String)
                    For Each p As PropertyInfo In t.GetProperties(BindingFlags.Public Or BindingFlags.Instance)
                        props.Add(p.Name & " : " & p.PropertyType.Name)
                    Next
                    For Each f As FieldInfo In t.GetFields(BindingFlags.Public Or BindingFlags.Instance)
                        props.Add(f.Name & " : " & f.FieldType.Name)
                    Next
                    types.Add(New With {.name = t.Name, .members = props})
                ElseIf t.IsEnum Then
                    Dim vals As New List(Of String)
                    For Each nm As String In [Enum].GetNames(t)
                        vals.Add(nm & " = " & Convert.ToInt64([Enum].Parse(t, nm)).ToString())
                    Next
                    enums.Add(New With {.name = t.Name, .values = vals})
                End If
            Next
        Catch ex As Exception
            Return New With {.error = ex.Message}
        End Try

        Return New With {
            .assembly = GetType(ECR3_API_Main).Assembly.FullName,
            .processMethods = methods,
            .dataClasses = types,
            .enums = enums
        }
    End Function

    '======================================================================
    '  Helpers
    '======================================================================
    Private Shared Function NextSeq() As UInteger
        If _seq >= 4294967294UI Then _seq = 1UI
        _seq += 1UI
        Return _seq
    End Function

    ''' <summary>Paymode to ECR3 message code - the kiosk's own table.</summary>
    Private Shared Function PaymentCode(ByVal payMode As String) As Integer
        Select Case UCase(Trim(payMode & ""))
            Case "AUTO" : Return 1
            Case "NETS" : Return 2
            Case "CASH CARD" : Return 3
            Case "FLASHPAY", "NETS-FLASH" : Return 4
            Case "CREDIT CARD", "VISA", "MASTER" : Return 6
            Case "BCA" : Return 8
            Case "EZLINK" : Return 9
            Case "PRE-AUTH" : Return 10
            Case "NETSQR" : Return 2          ' same message as NETS; the type does the work
            Case Else : Return 14
        End Select
    End Function

    Private Shared Function DeviceCode(ByVal sName As String, ByVal nFallback As Integer) As Integer
        Try
            Dim t As Type = GetType(message_code_device)
            If [Enum].IsDefined(t, sName) Then
                Return Convert.ToInt32([Enum].Parse(t, sName))
            End If
        Catch
        End Try
        Return nFallback
    End Function

    Private Shared Function FindType(ByVal sName As String) As Type
        Try
            For Each t As Type In GetType(ECR3_API_Main).Assembly.GetTypes()
                If String.Compare(t.Name, sName, True) = 0 Then Return t
            Next
        Catch
        End Try
        Return Nothing
    End Function

    ''' <summary>Set a property or field only if this SDK build has it.</summary>
    Private Shared Sub SetIfPresent(ByVal target As Object, ByVal sName As String, ByVal value As Object)
        If target Is Nothing Then Exit Sub
        Try
            Dim t As Type = target.GetType()
            Dim p As PropertyInfo = t.GetProperty(sName)
            If p IsNot Nothing AndAlso p.CanWrite Then
                p.SetValue(target, Convert.ChangeType(value, Nullable.GetUnderlyingType(p.PropertyType), Nothing), Nothing)
                Exit Sub
            End If
            Dim f As FieldInfo = t.GetField(sName)
            If f IsNot Nothing Then
                f.SetValue(target, Convert.ChangeType(value, f.FieldType))
            End If
        Catch
            '  Wrong type for this build - leave it at its default.
        End Try
    End Sub

    Private Shared Function CallToJson(ByVal data As Object) As String
        Try
            Dim m As MethodInfo = data.GetType().GetMethod("ToJSON")
            If m IsNot Nothing Then Return CStr(m.Invoke(data, Nothing))
        Catch
        End Try
        Return JsonConvert.SerializeObject(data)
    End Function

    ''' <summary>
    ''' Call a Process_* method without knowing in advance whether it takes
    ''' the JSON alone or the JSON plus a ByRef reply.
    ''' </summary>
    Private Shared Function InvokeFlexible(ByVal sMethod As String,
                                           ByVal sJson As String,
                                           ByRef sReply As String) As Boolean
        sReply = ""
        Dim api As New ECR3_API_Main(True)
        Dim mi As MethodInfo = Nothing

        For Each m As MethodInfo In api.GetType().GetMethods(BindingFlags.Public Or BindingFlags.Instance)
            If m.Name = sMethod Then
                mi = m
                Exit For
            End If
        Next
        If mi Is Nothing Then Throw New MissingMethodException("ECR3_API_Main." & sMethod & " does not exist in this build.")

        Dim ps() As ParameterInfo = mi.GetParameters()
        Dim args(ps.Length - 1) As Object
        If ps.Length >= 1 Then args(0) = sJson
        For i As Integer = 1 To ps.Length - 1
            args(i) = If(ps(i).ParameterType.ToString().Contains("String"), CObj(""), Nothing)
        Next

        Dim res As Object = mi.Invoke(api, args)

        For i As Integer = 1 To ps.Length - 1
            If ps(i).ParameterType.IsByRef AndAlso TypeOf args(i) Is String Then
                sReply = CStr(args(i))
                Exit For
            End If
        Next

        If TypeOf res Is Boolean Then Return CBool(res)
        Return True
    End Function

    ''' <summary>Pull every field out of a payment reply.</summary>
    Private Shared Sub ReadReply(ByVal r As EcrResult, ByVal sJson As String)
        If Trim(sJson & "") = "" Then Exit Sub
        Try
            Dim resp As CLS_Interface_ECR3_ResponseData_Payment =
                JsonConvert.DeserializeObject(Of CLS_Interface_ECR3_ResponseData_Payment)(sJson)
            If resp Is Nothing OrElse resp.Response_9_Fields Is Nothing Then Exit Sub

            For Each f As MSG_Fields In resp.Response_9_Fields
                Dim id As String = Trim(f.Field_1_Id & "")
                Dim v As String = Trim(f.Field_2_Data & "")
                If id = "" Then Continue For
                r.fields(id) = v

                Select Case id
                    Case "FIELD_ID_TXN_RESPONSE_TEXT" : r.message = v
                    Case "FIELD_ID_TXN_APPROV_CODE" : r.approvalCode = v
                    Case "FIELD_ID_TXN_HOST_RESP_CODE" : r.hostCode = v
                    Case "FIELD_ID_TXN_RRN" : r.rrn = v
                    Case "FIELD_ID_TXN_STAN" : r.stan = v
                    Case "FIELD_ID_TXN_BATCH" : r.batch = v
                    Case "FIELD_ID_TXN_TID" : r.tid = v
                    Case "FIELD_ID_TXN_MID" : r.mid = v
                    Case "FIELD_ID_TXN_CARD_NAME" : r.cardName = v
                    Case "FIELD_ID_TXN_MER_REF_NUM" : If v <> "" Then r.merchantRef = v
                End Select
            Next

            Dim t As String = UCase(Trim(r.message))
            If Trim(r.hostCode) = "00" Then
                r.outcome = "APPROVED"
                If t = "" Then r.message = "APPROVED"
            ElseIf t.StartsWith("APPROV") OrElse t = "SUCCESS" OrElse t = "SUCCESSFUL" Then
                r.outcome = "APPROVED"
            ElseIf t = "" Then
                r.outcome = "UNKNOWN"
            ElseIf LooksLikeCommsFailure(t) Then
                r.outcome = "UNKNOWN"
            Else
                r.outcome = "DECLINED"
            End If

        Catch ex As Exception
            r.outcome = "UNKNOWN"
            r.message = "Reply did not parse: " & ex.Message
        End Try
    End Sub

    Private Shared Function LooksLikeCommsFailure(ByVal t As String) As Boolean
        Dim keys() As String = {"TIMEOUT", "TIME OUT", "TIME-OUT", "NO RESPONSE", "NO REPLY",
                                "COMM", "CONNECT", "PORT", "LINK", "SEQUENCE", "UNREACHABLE",
                                "NOT RESPONDING", "BUSY", "INCOMPLETE"}
        For Each k As String In keys
            If InStr(t, k) > 0 Then Return True
        Next
        Return False
    End Function

    Private Shared Sub Fail(ByVal r As EcrResult, ByVal ex As Exception)
        r.ok = False
        r.outcome = "ERROR"
        Dim e As Exception = ex
        If TypeOf e Is TargetInvocationException AndAlso e.InnerException IsNot Nothing Then e = e.InnerException
        Dim sb As New Text.StringBuilder()
        Dim n As Integer = 0
        While e IsNot Nothing AndAlso n < 5
            If n > 0 Then sb.Append("  <- ")
            sb.Append(e.GetType().Name & ": " & e.Message)
            e = e.InnerException
            n += 1
        End While
        r.message = sb.ToString()
        Console.WriteLine("[ECR3_SDK_ERROR] {0} Reference={1}, Error={2}",
                          Now.ToString("yyyy-MM-dd HH:mm:ss.fff"), r.merchantRef, r.message)
    End Sub

    Private Shared Sub Log(ByVal r As EcrResult)
        Console.WriteLine("[{0}] {1,-8} {2,-9} {3}ms  {4}",
                          Now.ToString("HH:mm:ss"), r.operation.ToUpper(), r.outcome, r.elapsedMs, r.message)
    End Sub

End Class