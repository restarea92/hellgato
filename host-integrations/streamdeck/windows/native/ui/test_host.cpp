#define HELLGATO_NATIVE_UI_TEST
#include "native_ui.cpp"
#include <QMouseEvent>

#include <QDialog>
#include <QEventLoop>
#include <QKeyEvent>
#include <QLocale>
#include <QTcpServer>
#include <QTcpSocket>
#include <QTemporaryDir>
#include <QTextStream>
#include <QTranslator>

#include <deque>
#include <functional>
#include <stdexcept>

class ESDCoraDocksManagerEx : public QObject {
    Q_OBJECT
public:
    using QObject::QObject;
    int requests = 0;
public slots:
    void onRescan() { ++requests; }
};

int reconnectContract(QApplication &app) {
    QJsonObject results;
    std::array<std::uint8_t, 512> code{};
    constexpr std::array<std::uint8_t, 28> original{
        0x0f, 0x84, 0xd8, 0x00, 0x00, 0x00, 0x0f, 0x8c, 0xd2, 0x00, 0x00, 0x00, 0x48, 0x81, 0xc7, 0x80,
        0xf0, 0xfa, 0x02, 0x48, 0xb8, 0xdb, 0x34, 0xb6, 0xd7, 0x82, 0xde, 0x1b
    };
    std::memcpy(code.data() + 7, original.data(), original.size());
    const std::uint8_t *match = nullptr;
    results["fastInputFindsOneOriginal"] = FastInputInterval::scanContext(
        code.data(), code.data() + code.size(), match) && match == code.data() + 7;
    code[7 + 15] ^= 1;
    match = nullptr;
    results["fastInputRejectsChangedInstruction"] = FastInputInterval::scanContext(
        code.data(), code.data() + code.size(), match) && match == nullptr;
    code[7 + 15] ^= 1;
    code[7 + 2] += 17;
    match = nullptr;
    results["fastInputRejectsDivergentTargets"] = FastInputInterval::scanContext(
        code.data(), code.data() + code.size(), match) && match == nullptr;
    code[7 + 8] += 17;
    match = nullptr;
    results["fastInputAcceptsMovedTarget"] = FastInputInterval::scanContext(
        code.data(), code.data() + code.size(), match) && match == code.data() + 7;
    std::memcpy(code.data() + 50, original.data(), original.size());
    match = nullptr;
    results["fastInputRejectsAmbiguousInstructions"] = !FastInputInterval::scanContext(
        code.data(), code.data() + code.size(), match);
    ESDCoraDocksManagerEx manager;
    auto flush = [] { QCoreApplication::sendPostedEvents(nullptr, QEvent::MetaCall); };
    {
        LocalDockReconnect reconnect(&app, [&] { return &manager; });
        reconnect.poll(false, false, 0); reconnect.poll(true, true, 1000); flush();
        results["noRescanWithoutNeed"] = manager.requests == 0;
        reconnect.poll(true, false, 5000); flush();
        results["directRescanWithoutPairingDialog"] = manager.requests == 1 && QApplication::topLevelWidgets().isEmpty();
        reconnect.poll(true, true, 6000); reconnect.poll(true, true, 9000); flush();
        results["connectedStopsRetries"] = manager.requests == 1;
        reconnect.poll(true, false, 11000); flush();
        reconnect.poll(true, false, 11999); flush();
        results["failedAttemptBacksOff"] = manager.requests == 2;
        reconnect.poll(true, false, 12000); flush();
        reconnect.poll(true, false, 13999); flush();
        results["retryDelayIncreases"] = manager.requests == 3;
        reconnect.poll(true, false, 14000); reconnect.poll(false, false, 14001); flush();
        results["backendStopCancelsQueuedRescan"] = manager.requests == 3;
    }
    {
        LocalDockReconnect reconnect(&app, [&] { return &manager; });
        QDialog userDialog;
        userDialog.show();
        const int before = manager.requests;
        reconnect.poll(true, false, 20000); flush(); reconnect.poll(false, false, 20100);
        results["userDialogUntouched"] = manager.requests == before + 1 && userDialog.isVisible();
    }
    {
        QObject unknown;
        LocalDockReconnect reconnect(&app, [&] { return &unknown; });
        const int before = manager.requests;
        reconnect.poll(true, false, 30000); flush();
        results["unknownManagerDoesNotRun"] = manager.requests == before && !reconnect.status()["supported"].toBool();
    }
    {
        LocalDockReconnect reconnect(&app);
        reconnect.poll(true, false, 40000); flush();
        results["differentHostImageDoesNotRun"] = !reconnect.status()["supported"].toBool() && reconnect.status()["attempts"].toInt() == 0;
    }
    {
        const int before = manager.requests;
        auto reconnect = std::make_unique<LocalDockReconnect>(&app, [&] { return &manager; });
        reconnect->poll(true, false, 0);
        reconnect->poll(true, false, 1000);
        flush();
        results["overlappingPollsQueueOneRescan"] = manager.requests == before + 1;
        reconnect->poll(true, false, 2000);
        reconnect.reset();
        flush();
        results["shutdownCancelsQueuedRetry"] = manager.requests == before + 1;
    }
    QTextStream(stdout) << QJsonDocument(results).toJson(QJsonDocument::Compact) << '\n';
    for (const auto &value : results) if (!value.toBool()) return 1;
    return 0;
}

namespace {
const QString firstSerial = QStringLiteral("HGMOCK000003");
const QString secondSerial = QStringLiteral("HGMOCK000004");

void require(bool condition, const char *expectation) {
    if (!condition) throw std::runtime_error(expectation);
}

void await(const std::function<bool()> &observed, const char *expectation) {
    if (observed()) return;
    QEventLoop loop;
    QTimer poll;
    QObject::connect(&poll, &QTimer::timeout, &loop, [&] { if (observed()) loop.quit(); });
    poll.start(5);
    QTimer::singleShot(5000, &loop, &QEventLoop::quit);
    loop.exec();
    require(observed(), expectation);
}

struct Command {
    QJsonObject payload;
    QPointer<QTcpSocket> socket;
};

void respond(QTcpSocket *socket, int status, const QJsonObject &result) {
    const auto body = QJsonDocument(result).toJson(QJsonDocument::Compact);
    require(socket != nullptr, "mock response still has a client");
    // Pending-request tests use persistent connections to avoid transport replay.
    socket->write("HTTP/1.1 " + QByteArray::number(status) + (status == 200 ? " OK" : " Rejected") +
        "\r\nContent-Type: application/json\r\nConnection: keep-alive\r\nContent-Length: " + QByteArray::number(body.size()) +
        "\r\n\r\n" + body);
}

class MockBackend {
public:
    QString token = QString(40, 'a');
    QJsonObject state{{"serial", firstSerial}, {"connected", true}, {"available", true}, {"knobBrightness", 64},
        {"hostModelId", "SDOG00001"}, {"knobBrightnessSupported", true},
        {"capabilities", QJsonObject{{"vibration", true}}}, {"vibrationEnabled", QJsonValue::Null}};
    std::deque<Command> commands;
    int unauthorized = 0;
    bool prepared = true;
    QTcpServer server;

    QString endpoint() const { return QStringLiteral("http://127.0.0.1:%1").arg(server.serverPort()); }
    QByteArray stateRoute() const {
        if (!prepared) return "/state";
        return "/state?serial=" + state["serial"].toString().toUtf8();
    }

    MockBackend() {
        require(server.listen(QHostAddress::LocalHost), "listen on ephemeral loopback port");
        QObject::connect(&server, &QTcpServer::newConnection, &server, [this] {
            while (auto *socket = server.nextPendingConnection()) {
                QObject::connect(socket, &QTcpSocket::readyRead, socket, [this, socket, bytes = QByteArray()]() mutable {
                    bytes += socket->readAll();
                    while (true) {
                        const auto split = bytes.indexOf("\r\n\r\n");
                        if (split < 0) return;
                        const auto headers = bytes.left(split).split('\n');
                        int length = 0;
                        QByteArray authorization;
                        for (const auto &line : headers) {
                            if (line.toLower().startsWith("content-length:")) length = line.mid(15).trimmed().toInt();
                            if (line.toLower().startsWith("authorization:")) authorization = line.mid(14).trimmed();
                        }
                        if (bytes.size() < split + 4 + length) return;
                        const auto body = bytes.mid(split + 4, length);
                        bytes.remove(0, split + 4 + length);
                        const auto requestLine = headers.first().trimmed().split(' ');
                        if (requestLine.size() != 3) {
                            respond(socket, 400, {});
                            return;
                        }
                        if (authorization != "Bearer " + token.toUtf8()) {
                            ++unauthorized;
                            respond(socket, 401, {});
                        } else if (requestLine[0] == "GET" && requestLine[1] == stateRoute()) {
                            respond(socket, 200, state);
                        } else if (requestLine[0] == "POST" && requestLine[1] == "/control") {
                            commands.push_back({QJsonDocument::fromJson(body).object(), socket});
                        } else {
                            respond(socket, 404, {});
                        }
                    }
                });
                QObject::connect(socket, &QTcpSocket::disconnected, socket, &QObject::deleteLater);
            }
        });
    }

    Command take(const QString &action) {
        await([&] { return !commands.empty(); }, "backend received a control command");
        auto command = commands.front();
        commands.pop_front();
        require(command.payload["action"] == action, "expected action at the head of the command queue");
        return command;
    }
};

void writeFile(const QString &path, const QByteArray &bytes) {
    QSaveFile file(path);
    require(file.open(QIODevice::WriteOnly) && file.write(bytes) == bytes.size() && file.commit(), "write test configuration");
}

class PreparedConfig {
    QTemporaryDir directory;
public:
    explicit PreparedConfig(const MockBackend &backend) {
        require(directory.isValid(), "create temporary configuration directory");
        updateCredentials(backend);
        writeFile(directory.filePath("HellgatoNativeUi.json"), QJsonDocument(QJsonObject{
            {"schemaVersion", 1}, {"runtimeConfig", directory.filePath("runtime.json")}}).toJson());
        QByteArray lineup(12 + 128 + 164, '\0');
        std::memcpy(lineup.data(), "HGLINE1\0", 8);
        lineup[8] = 1;
        std::memcpy(lineup.data() + 12, "SDOG00001", 9);
        lineup[12 + 87] = 1;
        std::memcpy(lineup.data() + 12 + 128, "HGLAYT3\0", 8);
        writeFile(directory.filePath("HellgatoLineup.bin"), lineup);
    }

    void updateCredentials(const MockBackend &backend) const {
        writeFile(directory.filePath("runtime.json"), QJsonDocument(QJsonObject{
            {"endpoint", backend.endpoint()}, {"token", backend.token}}).toJson());
    }

    void initialize() const {
        auto path = directory.filePath("HellgatoNativeUi.json").toStdWString();
        require(HellgatoInitializePrepared(path.data()) == 0, "queue prepared initialization");
        QCoreApplication::sendPostedEvents(qApp, QEvent::MetaCall);
    }
};

class Preferences : public QWidget {
public:
    QVBoxLayout rows{this};
    QLabel serial;
    QWidget brightness;
    QPushButton firmware{"Update firmware"};
    QLineEdit name;
    int firmwareClicks = 0;

    explicit Preferences(const QString &selected) {
        auto *nameRow = new QWidget(this);
        nameRow->setObjectName("deviceNameRow");
        auto *nameLayout = new QHBoxLayout(nameRow);
        auto *nameLabel = new QLabel("Name:");
        nameLabel->setFixedWidth(180);
        nameLabel->setObjectName("lb_deviceNameText");
        name.setObjectName("le_deviceNameValue");
        nameLayout->addWidget(nameLabel);
        nameLayout->addSpacing(12);
        nameLayout->addWidget(&name);
        rows.addWidget(nameRow);

        serial.setObjectName("lb_SNValue");
        serial.setText(selected);
        rows.addWidget(&serial);
        brightness.setObjectName("brightnessRow");
        auto *layout = new QHBoxLayout(&brightness);
        auto *label = new QLabel("Brightness:");
        label->setObjectName("lb_text1");
        auto *darker = new QPushButton;
        darker->setObjectName("iconDarker");
        auto *slider = new QSlider(Qt::Horizontal);
        slider->setObjectName("brightnessSliderbar");
        slider->setRange(0, 100);
        slider->setSingleStep(5);
        auto *brighter = new QPushButton;
        brighter->setObjectName("iconBrighter");
        layout->addWidget(label);
        layout->addWidget(darker);
        layout->addWidget(slider, 1);
        layout->addWidget(brighter);
        rows.addWidget(&brightness);
        firmware.setObjectName("clb_updateFW");
        firmware.setMinimumSize(80, 24);
        firmware.setMaximumSize(200, 40);
        rows.addWidget(&firmware);
        connect(&firmware, &QPushButton::clicked, this, [this] { ++firmwareClicks; });
        resize(740, sizeHint().height());
        show();
    }

    void pressFirmware() {
        QKeyEvent press(QEvent::KeyPress, Qt::Key_Space, Qt::NoModifier);
        QKeyEvent release(QEvent::KeyRelease, Qt::Key_Space, Qt::NoModifier);
        QApplication::sendEvent(&firmware, &press);
        QApplication::sendEvent(&firmware, &release);
    }

    template<typename T> T *control(const char *name) const {
        auto *widget = findChild<T *>(name);
        require(widget != nullptr, name);
        return widget;
    }
};

void expectBrightness(const Command &command, const QString &serial, int value, bool persist) {
    if (command.payload["serial"] != serial || command.payload["value"] != value || command.payload["persist"] != persist) {
        QTextStream(stderr) << "Brightness expected " << serial << ' ' << value << ' ' << persist
            << ", received " << QJsonDocument(command.payload).toJson(QJsonDocument::Compact) << '\n';
    }
    require(command.payload["serial"] == serial && command.payload["value"] == value &&
        command.payload["persist"] == persist, "brightness command matches the device, value and persistence");
}

void editBrightness(Preferences &page, MockBackend &backend) {
    auto *slider = page.control<QSlider>("hellgatoKnobBrightness");
    slider->setSliderDown(true);
    slider->setValue(16);
    auto preview = backend.take("knobBrightness");
    expectBrightness(preview, firstSerial, 16, false);
    slider->setValue(29);
    slider->setValue(73);
    slider->setSliderDown(false);
    backend.state["vibrationEnabled"] = false;
    await([&] { return page.control<QPushButton>("hellgatoVibrationOff")->isChecked(); }, "state refreshed during pending preview");
    require(slider->value() == 73 && backend.commands.empty(), "keep the final edit while the preview is pending");
    respond(preview.socket, 200, {{"ok", true}});
    auto final = backend.take("knobBrightness");
    expectBrightness(final, firstSerial, 73, true);
    backend.state["knobBrightness"] = 73;
    respond(final.socket, 200, {{"ok", true}});
    page.control<QPushButton>("hellgatoKnobBrighter")->click();
    auto brighter = backend.take("knobBrightness");
    expectBrightness(brighter, firstSerial, 78, true);
    respond(brighter.socket, 200, {{"ok", false}});
    await([&] { return slider->value() == 73 && slider->parentWidget()->toolTip() == editorText()["editor_knob_brightness_error"].toString(); },
          "failed sun-button save restores the confirmed brightness and explains the error");
}

void reportIntervalChanges(Preferences &page, MockBackend &backend) {
    const auto report = [&](double interval) {
        auto command = backend.take("fastInputStatus");
        require(command.payload["intervalMs"] == interval && command.payload["status"] == "unsupported",
                "report the current interval and unsupported mock host");
        return command;
    };
    backend.state["fastInputIntervalMs"] = 4;
    auto old = report(4);
    backend.state["fastInputIntervalMs"] = 0.125;
    auto current = report(0.125);
    respond(current.socket, 200, {{"ok", true}});
    respond(old.socket, 200, {{"ok", true}});
    auto renewed = report(0.125);
    respond(renewed.socket, 200, {{"ok", true}});
    backend.state["fastInputIntervalMs"] = 50;
    auto stock = report(50);
    respond(stock.socket, 200, {{"ok", true}});
    auto *slider = page.control<QSlider>("hellgatoKnobBrightness");
    for (double invalid : {0.1, 0.0}) {
        const int marker = slider->value() + 1;
        backend.state["knobBrightness"] = marker;
        backend.state["fastInputIntervalMs"] = invalid;
        await([&] { return slider->value() == marker; }, "consume state with an unlisted interval");
    }
    backend.state.remove("fastInputIntervalMs");
}

void changeSelectedDevice(Preferences &page, MockBackend &backend, NativeUi *extension) {
    auto *on = page.control<QPushButton>("hellgatoVibrationOn");
    auto *off = page.control<QPushButton>("hellgatoVibrationOff");
    auto *slider = page.control<QSlider>("hellgatoKnobBrightness");
    const QPointF center = on->rect().center();
    auto mouse = [&](QEvent::Type type, QPointF position) {
        QMouseEvent event(type, position, on->mapToGlobal(position), Qt::LeftButton,
            type == QEvent::MouseButtonPress ? Qt::LeftButton : Qt::NoButton, Qt::NoModifier);
        QApplication::sendEvent(on, &event);
    };
    mouse(QEvent::MouseButtonPress, center);
    require(on->isChecked() && !off->isChecked(), "preview selection on mouse down");
    mouse(QEvent::MouseButtonRelease, QPointF(-10, -10));
    await([&] { return !on->isChecked() && off->isChecked(); }, "restore selection on cancelled click");
    require(backend.commands.empty(), "cancelled preview sends no command");
    mouse(QEvent::MouseButtonPress, center);
    const auto pressed = on->grab().toImage();
    mouse(QEvent::MouseButtonRelease, center);
    require(on->grab().toImage() == pressed, "release preserves the pressed selection color");
    auto first = backend.take("vibration");
    off->click();
    require(off->isChecked() && !on->isChecked() && backend.commands.empty(), "coalesce fast vibration changes");
    backend.state["vibrationEnabled"] = true;
    respond(first.socket, 200, {{"ok", true}, {"state", backend.state}});
    auto last = backend.take("vibration");
    require(last.payload["value"] == false && off->isChecked(), "keep the latest selection during confirmation");
    backend.state["vibrationEnabled"] = false;
    respond(last.socket, 200, {{"ok", true}, {"state", backend.state}});
    on->click();
    auto previous = backend.take("vibration");
    require(previous.payload["serial"] == firstSerial && previous.payload["value"] == true &&
        on->isEnabled() && on->isChecked() && !off->isChecked(), "show the requested vibration state without disabling the row");
    off->click();
    slider->setValue(15);
    auto previousBrightness = backend.take("knobBrightness");
    expectBrightness(previousBrightness, firstSerial, 15, true);
    page.serial.setText(secondSerial);
    backend.state["serial"] = secondSerial;
    backend.state["knobBrightness"] = 51;
    backend.state["vibrationEnabled"] = QJsonValue::Null;
    await([&] { return on->isEnabled() && slider->value() == 51; }, "second device opens before first device replies");
    off->click();
    auto current = backend.take("vibration");
    require(current.payload["serial"] == secondSerial && current.payload["value"] == false, "send vibration for the new device");
    slider->setValue(45);
    auto currentBrightness = backend.take("knobBrightness");
    expectBrightness(currentBrightness, secondSerial, 45, true);
    int completed = 0;
    QObject observer;
    QObject::connect(extension->findChild<QNetworkAccessManager *>(), &QNetworkAccessManager::finished,
        &observer, [&](QNetworkReply *reply) { if (reply->url().path() == "/control") ++completed; });
    respond(previous.socket, 200, {{"ok", false}});
    await([&] { return completed == 1; }, "consume the previous device's response");
    require(off->isEnabled() && off->isChecked(), "previous rejection leaves current selection visible");
    respond(previousBrightness.socket, 200, {{"ok", true}});
    await([&] { return completed == 2; }, "consume the previous brightness response");
    slider->setValue(46);
    backend.state["vibrationEnabled"] = false;
    respond(current.socket, 200, {{"ok", true}, {"state", backend.state}});
    await([&] { return off->isChecked() && off->isEnabled(); }, "second device confirms vibration");
    slider->setValue(51);
    respond(currentBrightness.socket, 200, {{"ok", true}});
    auto final = backend.take("knobBrightness");
    expectBrightness(final, secondSerial, 51, true);
    respond(final.socket, 200, {{"ok", true}});
    on->click();
    auto rejected = backend.take("vibration");
    respond(rejected.socket, 200, {{"ok", false}});
    await([&] { return off->isChecked() && on->isEnabled() &&
        page.control<QWidget>("hellgatoVibrationRow")->toolTip() == editorText()["editor_vibration_save_error"].toString(); }, "show vibration failure with last confirmed selection");
}

class EditorTranslator : public QTranslator {
public:
    explicit EditorTranslator(const char *code) : language_(QString::fromLatin1(code)) {}
    bool isEmpty() const override { return false; }
    QString translate(const char *context, const char *source, const char *, int) const override {
        return qstrcmp(context, "EGQTApplicationInformation") == 0 && qstrcmp(source, "LOCALIZED_LANGUAGE_CODE") == 0
            ? language_ : QString();
    }

private:
    QString language_;
};

void testEditorLanguages(Preferences &page) {
    auto *row = page.control<QWidget>("hellgatoKnobBrightnessRow");
    auto *vibration = page.control<QWidget>("hellgatoVibrationRow");
    auto expectLanguage = [&](const char *catalog) {
        const auto expected = editorCatalogs().value(catalog).toObject();
        require(!expected.isEmpty() && editorText() == expected, "select the expected editor catalog");
        await([&] {
            return row->findChild<QLabel *>()->text() == expected["editor_knob_brightness"].toString() &&
                vibration->findChild<QLabel *>(QString(), Qt::FindDirectChildrenOnly)->text() == expected["editor_vibration"].toString() &&
                page.control<QPushButton>("hellgatoVibrationOn")->text() == expected["editor_vibration_on"].toString() &&
                page.control<QPushButton>("hellgatoVibrationOff")->text() == expected["editor_vibration_off"].toString() &&
                page.control<QLabel>("hellgatoVibrationState")->text() == expected["editor_vibration_state_unavailable"].toString() &&
                vibration->toolTip() == expected["editor_vibration_saved_on_device"].toString();
        }, "refresh device controls in the editor language");
    };
    expectLanguage("en");
    const struct { const char *code; const char *catalog; } locales[] = {
        {"de", "de"}, {"es", "es"}, {"fr", "fr"}, {"ja", "ja"}, {"ko", "ko"},
        {"zh_CN", "zh-Hans"}, {"zh_TW", "zh-Hant"}, {"unknown", "en"},
    };
    for (const auto &locale : locales) {
        EditorTranslator translator(locale.code);
        require(qApp->installTranslator(&translator), "install the editor translator");
        expectLanguage(locale.catalog);
        qApp->removeTranslator(&translator);
    }
}

void testPreferences() {
    MockBackend backend;
    PreparedConfig config(backend);
    Preferences page(firstSerial);
    Preferences physical("REAL-123");
    config.initialize();
    auto *extension = dynamic_cast<NativeUi *>(qApp->findChild<QObject *>("hellgatoNativeBrightnessRowV2", Qt::FindDirectChildrenOnly));
    require(extension != nullptr, "initialization installed UI");
    auto *row = page.control<QWidget>("hellgatoKnobBrightnessRow");
    auto *slider = page.control<QSlider>("hellgatoKnobBrightness");
    auto *vibration = page.control<QWidget>("hellgatoVibrationRow");
    auto *on = page.control<QPushButton>("hellgatoVibrationOn");
    require(!row->isVisible(), "prepared controls wait for authenticated device state");
    await([&] { return slider->isEnabled() && row->isVisible() && slider->value() == 64; }, "load saved brightness");
    require(page.rows.indexOf(row) == page.rows.indexOf(&page.brightness) + 1 &&
        page.rows.indexOf(vibration) == page.rows.indexOf(row) + 1, "insert device controls beside native brightness");
    auto *unknown = page.control<QLabel>("hellgatoVibrationState");
    require(unknown->foregroundRole() == QPalette::WindowText &&
        unknown->palette().color(QPalette::WindowText) == page.name.palette().color(page.name.foregroundRole()),
        "render unknown vibration with the device label color");
    require(page.control<QLabel>("hellgatoVibrationState")->isVisible() && !on->isChecked() &&
        !page.control<QPushButton>("hellgatoVibrationOff")->isChecked(), "show unknown vibration without choosing a value");
    testEditorLanguages(page);
    for (int width : {740, 890}) {
        page.resize(width, page.height());
        QCoreApplication::sendPostedEvents(nullptr, QEvent::LayoutRequest);
        require(on->mapTo(&page, QPoint()).x() == page.name.mapTo(&page, QPoint()).x(), "align vibration with device name at both widths");
    }
    physical.pressFirmware();
    page.pressFirmware();
    require(page.firmware.maximumSize() == QSize(0, 0) && page.firmwareClicks == 0 &&
        physical.firmwareClicks == 1 && !physical.findChild<QWidget *>("hellgatoKnobBrightnessRow"), "firmware input isolated to physical device");

    reportIntervalChanges(page, backend);
    editBrightness(page, backend);
    changeSelectedDevice(page, backend, extension);
    backend.state["connected"] = false;
    await([&] { return !slider->isEnabled() && !vibration->isVisible(); }, "disconnect disables brightness and hides vibration");
    require(row->isVisible() && slider->value() == 51, "offline device retains saved brightness");
    backend.state["hostModelId"] = "SDOG00002";
    await([&] { return !row->isVisible(); }, "hide brightness for an undeclared model");
    backend.state["hostModelId"] = "SDOG00001";
    backend.state["knobBrightnessSupported"] = false;
    backend.state["connected"] = true;
    await([&] { return vibration->isVisible(); }, "connected state with vibration support received");
    require(!row->isVisible(), "adapter must also declare knob brightness");
    backend.state["knobBrightnessSupported"] = true;

    backend.token.fill('b');
    await([&] { return backend.unauthorized > 0 && !vibration->isVisible(); }, "authentication loss withdraws controls");
    config.updateCredentials(backend);
    await([&] { return row->isVisible() && slider->isEnabled(); }, "new runtime credentials restore the device");
    config.initialize();
    await([&] { return slider->isEnabled() && row->isVisible(); }, "repeated initialization reloads state");
    require(page.findChildren<QWidget *>("hellgatoKnobBrightnessRow").size() == 1 &&
        page.findChildren<QWidget *>("hellgatoVibrationRow").size() == 1, "repeated initialization keeps a single set of controls");

    auto transient = std::make_unique<Preferences>(secondSerial);
    await([&] { return transient->findChild<QSlider *>("hellgatoKnobBrightness") != nullptr; }, "second page installed");
    transient->control<QSlider>("hellgatoKnobBrightness")->setValue(22);
    auto pending = backend.take("knobBrightness");
    expectBrightness(pending, secondSerial, 22, true);
    transient->control<QPushButton>("hellgatoVibrationOn")->click();
    auto pendingVibration = backend.take("vibration");
    transient.reset();
    require(extension->controlRecordCount() == 1, "closing the page releases its controls immediately");
    backend.state["knobBrightness"] = 22;
    respond(pending.socket, 200, {{"ok", true}});
    respond(pendingVibration.socket, 200, {{"ok", false}});
    await([&] { return slider->value() == 22 && on->isEnabled(); }, "surviving page stays usable after both late replies");

    page.serial.setText("REAL-123");
    await([&] { return row->isHidden() && vibration->isHidden(); }, "switching to a physical device hides extension controls");
    page.pressFirmware();
    require(page.firmwareClicks == 1 && page.firmware.minimumSize() == QSize(80, 24) &&
        page.firmware.maximumSize() == QSize(200, 40), "restore the host firmware control on device switch");
    page.serial.setText(secondSerial);
    await([&] { return row->isVisible(); }, "return to virtual device");
    QKeyEvent increase(QEvent::KeyPress, Qt::Key_Right, Qt::NoModifier);
    QApplication::sendEvent(slider, &increase);
    auto interrupted = backend.take("knobBrightness");
    expectBrightness(interrupted, secondSerial, 27, true);
    require(HellgatoShutdown(nullptr) == 0, "queue shutdown during a save");
    QPointer<QWidget> removed(row);
    await([&] { return removed.isNull() && (!interrupted.socket ||
        interrupted.socket->state() == QAbstractSocket::UnconnectedState); }, "shutdown removes installed controls and aborts the pending save");
    require(page.firmware.minimumSize() == QSize(80, 24) && page.firmware.maximumSize() == QSize(200, 40),
            "shutdown restores host firmware layout");
    require(HellgatoShutdown(nullptr) == 0, "repeat shutdown");
    QCoreApplication::sendPostedEvents(qApp, QEvent::MetaCall);
    config.initialize();
    await([&] {
        auto *fresh = page.findChild<QSlider *>("hellgatoKnobBrightness");
        return fresh && fresh->isEnabled() && fresh->value() == 22;
    }, "restart during the same session restores confirmed state");
    require(backend.commands.empty(), "restart does not replay the interrupted command");
    require(HellgatoShutdown(nullptr) == 0, "queue cleanup");
    await([&] { return !page.findChild<QWidget *>("hellgatoKnobBrightnessRow"); }, "release restarted UI");
}

void testLegacyPreferences() {
    MockBackend backend;
    backend.prepared = false;
    Preferences page(secondSerial);
    NativeUi extension({{"endpoint", backend.endpoint()}, {"token", backend.token}, {"serial", firstSerial}});
    require(!page.findChild<QWidget *>("hellgatoKnobBrightnessRow"), "other virtual serial keeps original controls");
    page.serial.setText(firstSerial);
    await([&] {
        auto *slider = page.findChild<QSlider *>("hellgatoKnobBrightness");
        return slider && slider->isEnabled() && slider->value() == 64;
    }, "standalone configuration reads the legacy state route for its serial");
    page.serial.setText(secondSerial);
    await([&] { return page.control<QWidget>("hellgatoKnobBrightnessRow")->isHidden(); }, "legacy row follows exact serial selection");
    require(page.firmware.minimumSize() == QSize(80, 24) && page.firmware.maximumSize() == QSize(200, 40),
            "other virtual device recovers its firmware controls");
}

}

int main(int argc, char **argv) {
    QApplication app(argc, argv);
    app.setQuitOnLastWindowClosed(false);
    QLocale::setDefault(QLocale::Korean);
    if (app.arguments().contains("--reconnect-contract")) return reconnectContract(app);
    try {
        testPreferences();
        testLegacyPreferences();
        QTextStream(stdout) << QJsonDocument(QJsonObject{{"devicePreferences", true}}).toJson(QJsonDocument::Compact) << '\n';
        return 0;
    } catch (const std::exception &error) {
        QTextStream(stderr) << "Device preferences failed: " << error.what() << '\n';
        return 1;
    }
}

#include "test_host.moc"
