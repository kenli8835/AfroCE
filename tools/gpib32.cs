using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

[assembly: DefaultDllImportSearchPaths(DllImportSearchPath.System32)]

// Runs as x86 so Windows loads the same bitness of the installed driver as EZ_EMC.
static class Gpib32
{
    const uint VisaTimeout = 0x3FFF001A;
    const int VisaMore = 0x3FFF0006;
    const int IbError = 0x8000;
    const int IbEnd = 0x2000;
    const int MaxReply = 4 * 1024 * 1024;
    const string VisaDll = "visa32.dll";
    const string IbDll = "gpib-32.dll";

    [DllImport(VisaDll)] static extern int viOpenDefaultRM(out uint rm);
    [DllImport(VisaDll, CharSet = CharSet.Ansi, ExactSpelling = true)]
    static extern int viOpen(uint rm, string resource, uint mode, uint timeout, out uint session);
    [DllImport(VisaDll)] static extern int viSetAttribute(uint session, uint attribute, uint value);
    [DllImport(VisaDll)] static extern int viWrite(uint session, byte[] buffer, uint count, out uint written);
    [DllImport(VisaDll)] static extern int viRead(uint session, [Out] byte[] buffer, uint count, out uint read);
    [DllImport(VisaDll)] static extern int viClose(uint session);

    [DllImport(IbDll)] static extern int ibdev(int board, int pad, int sad, int timeout, int eot, int eos);
    [DllImport(IbDll)] static extern int ibonl(int unit, int online);
    [DllImport(IbDll)] static extern int ibtmo(int unit, int timeout);
    [DllImport(IbDll)] static extern int ibwrt(int unit, byte[] buffer, int count);
    [DllImport(IbDll)] static extern int ibrd(int unit, [Out] byte[] buffer, int count);
    [DllImport(IbDll)] static extern int ThreadIbsta();
    [DllImport(IbDll)] static extern int ThreadIberr();
    [DllImport(IbDll)] static extern int ThreadIbcntl();

    static void CheckVisa(int status, string operation)
    {
        if (status < 0)
            throw new IOException(operation + " failed (0x" + status.ToString("X8") + ")");
    }

    static void CheckIb(int status, string operation)
    {
        if ((status & IbError) != 0)
            throw new IOException(operation + " failed (iberr=" + ThreadIberr() +
                ", ibsta=0x" + status.ToString("X4") + ")");
    }

    static int IbTimeout(int ms)
    {
        // NI-488.2 timeout codes start at 5 for 1 ms.
        int[] limits = { 1, 3, 10, 30, 100, 300, 1000, 3000, 10000, 30000, 100000, 300000, 1000000 };
        for (int i = 0; i < limits.Length; i++)
            if (ms <= limits[i]) return 5 + i;
        return 17;
    }

    static void Reply(string status, byte[] value)
    {
        Console.WriteLine(status + "\t" + Convert.ToBase64String(value));
    }

    static void Main(string[] args)
    {
        bool visa = args[0] == "visa32";
        int board = Int32.Parse(args[1].Substring(4));
        uint rm = 0;
        var sessions = new Dictionary<int, uint>();
        var units = new Dictionary<int, int>();
        try
        {
            if (visa) CheckVisa(viOpenDefaultRM(out rm), "viOpenDefaultRM");
            Reply("OK", new byte[0]);
            string line;
            while ((line = Console.ReadLine()) != null)
            {
                try
                {
                    string[] request = line.Split('\t');
                    int address = Int32.Parse(request[1]);
                    int timeout = Int32.Parse(request[2]);
                    byte[] command = Convert.FromBase64String(request[3]);
                    bool query = request[0] == "Q";
                    string resource = "GPIB" + board + "::" + address + "::INSTR";
                    if (visa)
                    {
                        uint session;
                        if (!sessions.TryGetValue(address, out session))
                        {
                            CheckVisa(viOpen(rm, resource, 0, 0, out session), "viOpen " + resource);
                            sessions.Add(address, session);
                        }
                        uint written;
                        CheckVisa(viSetAttribute(session, VisaTimeout, (uint)timeout), "viSetAttribute");
                        CheckVisa(viWrite(session, command, (uint)command.Length, out written), "viWrite");
                        if (written != command.Length) throw new IOException("Incomplete VISA write");
                        Reply("OK", query ? ReadReply(session, 0, true) : new byte[0]);
                    }
                    else
                    {
                        int unit;
                        if (!units.TryGetValue(address, out unit))
                        {
                            unit = ibdev(board, address, 0, IbTimeout(timeout), 1, 0);
                            if (unit < 0) CheckIb(ThreadIbsta() | IbError, "ibdev " + resource);
                            units.Add(address, unit);
                        }
                        CheckIb(ibtmo(unit, IbTimeout(timeout)), "ibtmo");
                        CheckIb(ibwrt(unit, command, command.Length), "ibwrt");
                        if (ThreadIbcntl() != command.Length) throw new IOException("Incomplete GPIB write");
                        Reply("OK", query ? ReadReply(0, unit, false) : new byte[0]);
                    }
                }
                catch (Exception exc)
                {
                    Reply("ERR", Encoding.UTF8.GetBytes(exc.Message));
                }
            }
        }
        catch (Exception exc)
        {
            Reply("ERR", Encoding.UTF8.GetBytes(exc.Message));
        }
        finally
        {
            foreach (uint session in sessions.Values) viClose(session);
            foreach (int unit in units.Values) ibonl(unit, 0);
            if (rm != 0) viClose(rm);
        }
    }

    static byte[] ReadReply(uint session, int unit, bool visa)
    {
        byte[] buffer = new byte[16384];
        using (var result = new MemoryStream())
        {
            while (result.Length < MaxReply)
            {
                int count;
                bool more;
                if (visa)
                {
                    uint read;
                    int status = viRead(session, buffer, (uint)buffer.Length, out read);
                    CheckVisa(status, "viRead");
                    count = (int)read;
                    more = status == VisaMore;
                }
                else
                {
                    int status = ibrd(unit, buffer, buffer.Length);
                    CheckIb(status, "ibrd");
                    count = ThreadIbcntl();
                    more = (status & IbEnd) == 0 && count == buffer.Length;
                }
                result.Write(buffer, 0, count);
                if (!more) return result.ToArray();
                if (count == 0) break;
            }
        }
        throw new IOException("GPIB response exceeded the supported size");
    }
}
