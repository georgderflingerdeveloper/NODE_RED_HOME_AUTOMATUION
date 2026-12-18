using System;
using System.IO;
using System.Threading;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Runtime.Serialization;
using Phidgets;

// Loads the compiled PIEAST program. The local libphidget21 implements simulated outputs only.
class GalleryVariations
{
    const int Lower = 0, Upper = 1;
    const BindingFlags Internal = BindingFlags.Instance | BindingFlags.NonPublic;
    static readonly int[] GalleryPins = {0, 1, 3, 4, 5, 6, 7, 8, 9, 10};
    static readonly TextWriter Report = Console.Out;

    [DllImport("phidget21")] static extern void FlushReports();
    [DllImport("phidget21")] static extern void Reattach(int card);
    [DllImport("phidget21")] static extern void DelayNextReport(int delay);
    [DllImport("phidget21")] static extern void RejectUpperOff(int pin);
    [DllImport("phidget21")] static extern int Requested(int card);
    [DllImport("phidget21")] static extern int UnsafeLowerWrites();
    [DllImport("phidget21")] static extern void StartLowerOrder();
    [DllImport("phidget21")] static extern int FinishLowerOrder();
    [DllImport("phidget21")] static extern int Writes();
    [DllImport("phidget21")] static extern void MeasureOverlap();
    [DllImport("phidget21")] static extern int Peak(int card);
    [DllImport("phidget21")] static extern int PeakTotal();

    readonly object[] cards = new object[2];
    readonly object upperLock;
    readonly Action<string> send;
    readonly Action<int, bool> writeLower;
    readonly Action advance, detach;
    readonly FieldInfo pending;
    int expectedUpper, expectedLower, next;
    int seed, step;
    readonly int[] operationCounts = new int[12];

    GalleryVariations()
    {
        var image = Assembly.LoadFrom("light.exe");
        var roomType = image.GetType("HomeAutomation.Livingroom_east", true);
        var control = image.GetType("HomeAutomation.LightControlEast", true);
        var room = FormatterServices.GetUninitializedObject(roomType);
        var controllers = Array.CreateInstance(control, 2);
        for (int i = 0; i < cards.Length; i++)
        {
            var outputs = FormatterServices.GetUninitializedObject(typeof(InterfaceKitDigitalOutputCollection));
            typeof(InterfaceKitDigitalOutputCollection).GetField("phid", Internal).SetValue(outputs, (IntPtr)i);
            cards[i] = Activator.CreateInstance(control, new object[] {60000d,60000d,60000d,
                i == Lower ? 6 : 0, i == Lower ? 7 : 11, outputs, i == Lower});
            controllers.SetValue(cards[i], i);
        }
        roomType.GetField("LightControlMulti", Internal).SetValue(room, controllers);
        send = (Action<string>)Delegate.CreateDelegate(typeof(Action<string>), room, roomType.GetMethod("UDPReceiveFromGui__EDataReceived", Internal));
        writeLower = (Action<int,bool>)Delegate.CreateDelegate(typeof(Action<int,bool>), cards[Lower], control.GetMethod("TurnSingleLight"));
        advance = (Action)Delegate.CreateDelegate(typeof(Action), cards[Upper], control.GetMethod("AdvanceUpperGallery", Internal));
        detach = (Action)Delegate.CreateDelegate(typeof(Action), cards[Upper], control.GetMethod("CardDetached"));
        pending = control.GetField("nextUpperChannel", Internal);
        upperLock = control.GetField("cardLock", Internal).GetValue(cards[Upper]);
    }

    static int Bit(int state, int pin, bool on)
    {
        return on ? state | (1 << pin) : state & ~(1 << pin);
    }

    void Reset()
    {
        lock (upperLock)
        {
            detach();
            Reattach(Upper);
            Reattach(Lower);
            RejectUpperOff(-1);
            DelayNextReport(0);
            send("TURN-GALLERY-UP-OFF");
            expectedUpper = expectedLower = 0;
            next = -1;
        }
    }

    void Verify()
    {
        if (Requested(Upper) != expectedUpper || Requested(Lower) != expectedLower || UnsafeLowerWrites() != 0)
            throw new Exception(string.Format("Seed {0}, Schritt {1}: oben {2} erwartet {3}, unten {4} erwartet {5}, gesperrte Einschaltungen {6}",
                seed, step, Requested(Upper), expectedUpper, Requested(Lower), expectedLower, UnsafeLowerWrites()));
    }

    void LowerSpots()
    {
        Reset();
        const int window = 1 << 6, ceiling = 1 << 7, spots = 1 << 14;
        const int independent = 0x3f00; // DO8 bis DO13
        var lower = cards[Lower];
        var button = (Action<bool,string>)Delegate.CreateDelegate(typeof(Action<bool,string>),
            lower, lower.GetType().GetMethod("HandleButton"));
        Action tap = () => { button(true, "DI1"); button(false, "DI1"); };
        Single(11, true, false);
        for (int pin = 8; pin <= 13; pin++) writeLower(pin, true);
        StartLowerOrder();
        send("TURN-GALLERY-DOWN-ON");
        if (FinishLowerOrder() != 0x12f) throw new Exception("Erwartete Reihenfolge DO0, DO1, DO14");
        expectedLower = independent | 3 | spots;
        Verify();
        send("TURN-GALLERY-DOWN-OFF");
        expectedLower = independent;
        Verify();
        send("TURN-GALLERY-DOWN-3-ON");
        expectedLower |= spots;
        Verify();
        send("TURN-PIEAST-LED-14-OFF");
        expectedLower = independent;
        Verify();
        for (int round = 0; round < 2; round++)
            foreach (int value in new[] {window, ceiling, spots, 0})
            {
                tap();
                expectedLower = independent | value;
                Verify();
            }
        const int group = window | ceiling | spots | 3;
        button(true, "DI1");
        Thread.Sleep(1150);
        Verify();
        Thread.Sleep(520);
        expectedLower = independent | group;
        Verify();
        button(false, "DI1");
        Verify();
        // Ein zweiter Langdruck bleibt ein Einschaltbefehl.
        button(true, "DI1");
        Thread.Sleep(1600);
        button(false, "DI1");
        Verify();
        tap();
        expectedLower = independent;
        Verify();
        // Ein externer Gruppenbefehl ersetzt den zuvor gemerkten Langdruck.
        button(true, "DI1");
        Thread.Sleep(1600);
        button(false, "DI1");
        send("TURN-GALLERY-DOWN-OFF");
        tap();
        Verify();
        send("TURN-GALLERY-DOWN-1-ON");
        tap();
        expectedLower = independent | 1 | window;
        Verify();
        send("TURN-LIGHTBAR-OVER-RIGHTWINDOW-BESIDE-DOOR-OFF");
        send("TURN-LIGHT-WINDOW-SOUTHEAST-UPSIDE-ON");
        send("TURN-GALLERY-DOWN-ON");
        expectedLower = independent | 3 | ceiling | spots;
        Verify();
        send("TURN-ALL-LIGHTS-OFF");
        expectedLower = 0;
        Verify();
        Report.WriteLine("OK: Taster DO6/7/14/Aus, Langdruck DO0/1/14/6/7, Wiederholung, Loslassen, Kurz-Aus, Galerie unten und Haus-Aus.");
        Reset();
    }

    void Single(int number, bool on, bool late)
    {
        DelayNextReport(late ? 1 : 0);
        send("TURN-GALLERY-UP" + number + (on ? "-ON" : "-OFF"));
        DelayNextReport(0);
        expectedUpper = Bit(expectedUpper, number == 11 ? 11 : GalleryPins[number-1], on);
        if (number <= 10) next = -1;
    }

    void Group(bool on)
    {
        send(on ? "TURN-GALLERY-UP-ON" : "TURN-GALLERY-UP-OFF");
        if (!on)
        {
            foreach (int pin in GalleryPins) expectedUpper = Bit(expectedUpper, pin, false);
            next = -1;
        }
        else if (next < 0)
        {
            next = GalleryPins.Length - 1;
            expectedUpper = Bit(expectedUpper, GalleryPins[next--], true);
        }
    }

    void Tick()
    {
        // Accelerate only the 500 ms scheduler. The program still chooses the output and checks its echo.
        if ((int)pending.GetValue(cards[Upper]) >= 0) advance();
        if (next >= 0) expectedUpper = Bit(expectedUpper, GalleryPins[next--], true);
    }

    void RandomRun(int number)
    {
        seed = number;
        Reset();
        var random = new Random(seed);
        for (step = 0; step < 32; step++)
        {
            int operation = random.Next(operationCounts.Length);
            operationCounts[operation]++;
            int circuit = random.Next(1, 12);
            bool on = random.Next(2) == 1;
            switch (operation)
            {
                case 0: case 1: Single(circuit, on, false); break;
                case 2: Single(circuit, on, true); break;
                case 3: Single(circuit, on, false); Single(circuit, on, false); break;
                case 4: case 5: Group(on); break;
                case 6: case 7: Tick(); break;
                case 8: FlushReports(); break;
                case 9:
                    detach(); Reattach(Upper); expectedUpper = 0; next = -1;
                    break;
                case 10:
                    int pin = random.Next(16);
                    writeLower(pin, on);
                    if (!(pin >= 2 && pin <= 5 && on)) expectedLower = Bit(expectedLower, pin, on);
                    break;
                case 11: Single(11, on, false); break;
            }
            Verify();
        }
    }

    int Examples()
    {
        int failures = 0;
        for (int number = 1; number <= GalleryPins.Length; number++)
        {
            Reset();
            Single(number, true, true);
            Group(false);
            FlushReports();
            if (Requested(Upper) != 0) failures++;
        }
        Report.WriteLine("Verzögertes Ein gefolgt von Gruppen-Aus: {0}/10 fehlerhaft", failures);

        int lateOffFailures = 0;
        for (int number = 1; number <= GalleryPins.Length; number++)
        {
            Reset();
            Single(number, true, false);
            Single(number, false, true);
            Group(true);
            for (int i = 1; i < GalleryPins.Length; i++) Tick();
            FlushReports();
            if (Requested(Upper) != expectedUpper) lateOffFailures++;
        }
        Report.WriteLine("Verzögertes Aus gefolgt von Gruppen-Ein: {0}/10 fehlerhaft", lateOffFailures);

        int remaining = 0;
        foreach (int stuckPin in GalleryPins)
        {
            Reset();
            for (int i = 1; i <= 11; i++) Single(i, true, false);
            RejectUpperOff(stuckPin);
            Group(false);
            if (Requested(Upper) != ((1 << stuckPin) | (1 << 11))) remaining++;
            RejectUpperOff(-1);
            Group(false);
            Verify();
        }
        Report.WriteLine("Ein Ausgang quittiert Aus nicht, übrige Kreise aus und Kreis 11 erhalten: {0}/10 fehlerhaft", remaining);
        return failures + lateOffFailures + remaining;
    }

    void ConcurrentRuns(int rounds)
    {
        const int lanes = 8, batch = 12;
        var threads = new Thread[lanes];
        var lastOn = new bool[lanes];
        var pins = new[] {0, 1, 6, 11};
        Exception workerError = null;
        using (var barrier = new Barrier(lanes + 1))
        {
            MeasureOverlap();
            for (int i = 0; i < lanes; i++)
            {
                int lane = i;
                threads[lane] = new Thread(delegate()
                {
                    for (int round = 1; round <= rounds; round++)
                    {
                        barrier.SignalAndWait();
                        try
                        {
                            var random = new Random(round * 37 + lane);
                            for (int j = 0; j < batch; j++)
                            {
                                bool on = random.Next(2) == 1;
                                lastOn[lane] = on;
                                if (lane < 3) writeLower(pins[lane], on);
                                else if (lane == 3) writeLower(random.Next(2, 6), on);
                                else if (lane == 4) send("TURN-GALLERY-UP11-" + (on ? "ON" : "OFF"));
                                else if (lane == 5) send(on ? "TURN-GALLERY-UP-ON" : "TURN-GALLERY-UP-OFF");
                                else send("TURN-GALLERY-UP" + random.Next(1,11) + (on ? "-ON" : "-OFF"));
                            }
                        }
                        catch (Exception error) { Interlocked.CompareExchange(ref workerError, error, null); }
                        barrier.SignalAndWait();
                    }
                });
                threads[lane].IsBackground = true;
                threads[lane].Start();
            }
            for (int round = 1; round <= rounds; round++)
            {
                Reset();
                barrier.SignalAndWait();
                barrier.SignalAndWait();
                if (workerError != null) throw new Exception("Parallele Runde " + round, workerError);
                // The fence follows every sender. It must leave independent outputs intact.
                send("TURN-GALLERY-UP-OFF");
                expectedUpper = lastOn[4] ? 1 << 11 : 0;
                for (int i = 0; i < 3; i++)
                    expectedLower = Bit(expectedLower, pins[i], lastOn[i]);
                seed = round;
                step = batch * lanes;
                Verify();
                if (Peak(Lower) > 1 || Peak(Upper) > 1)
                    throw new Exception("Paralleler Treiberzugriff in Runde " + round);
            }
            foreach (var thread in threads) thread.Join();
        }
        Report.WriteLine("{0} Parallelrunden mit {1} Threads und {2} Befehlen. Maximal gleichzeitig unten {3}, oben {4}, über beide Karten {5}.",
            rounds, lanes, (long)rounds * lanes * batch, Peak(Lower), Peak(Upper), PeakTotal());
    }

    static int Main(string[] args)
    {
        Console.SetOut(TextWriter.Null);
        var suite = new GalleryVariations();
        int runs = args.Length > 0 && args[0] != "baseline" ? int.Parse(args[0]) : 25000;
        lock (suite.upperLock)
        {
            int failed = suite.Examples();
            if (args.Length == 1 && args[0] == "baseline") return 0;
            if (failed != 0) return 1;
            suite.LowerSpots();
            for (int i = 1; i <= runs; i++) suite.RandomRun(i);
            suite.Group(false);
            Report.WriteLine("{0} Seeds, je 32 Operationen, {1} geprüfte Schritte. {2} simulierte Ausgangsaufrufe. Unerlaubte Einschaltungen unten: {3}.",
                runs, (long)runs * 32, Writes(), UnsafeLowerWrites());
            Report.WriteLine("Anzahl je Operationszweig: " + string.Join(", ", Array.ConvertAll(suite.operationCounts, x => x.ToString())));
        }
        suite.ConcurrentRuns(args.Length > 1 ? int.Parse(args[1]) : 2000);
        return 0;
    }
}
