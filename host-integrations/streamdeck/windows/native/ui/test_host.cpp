#define HELLGATO_NATIVE_UI_TEST
#include "native_ui.cpp"
#include <QTemporaryDir>

#include <QEventLoop>
#include <QTcpServer>
#include <QTcpSocket>
#include <QTextStream>
#include <QAction>
#include <QDialog>
#include <QCheckBox>

#include <functional>
#include <vector>

class ESDDeviceComboBox : public QWidget {
    Q_OBJECT
public:
    using QWidget::QWidget;
};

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
    std::array<std::uint8_t, 96> code{};
    constexpr std::array<std::uint8_t, 24> original{
        0x00, 0x00, 0x0f, 0x8c, 0xd2, 0x00, 0x00, 0x00, 0x48, 0x81, 0xc7, 0x80,
        0xf0, 0xfa, 0x02, 0x48, 0xb8, 0xdb, 0x34, 0xb6, 0xd7, 0x82, 0xde, 0x1b
    };
    std::memcpy(code.data() + 7, original.data(), original.size());
    const std::uint8_t *match = nullptr;
    results["fastInputFindsOneOriginal"] = FastInputInterval::scanContext(
        code.data(), code.data() + code.size(), match) && match == code.data() + 7;
    code[7 + 11] ^= 1;
    match = nullptr;
    results["fastInputRejectsChangedInstruction"] = FastInputInterval::scanContext(
        code.data(), code.data() + code.size(), match) && match == nullptr;
    code[7 + 11] ^= 1;
    std::memcpy(code.data() + 50, original.data(), original.size());
    match = nullptr;
    results["fastInputRejectsAmbiguousInstructions"] = !FastInputInterval::scanContext(
        code.data(), code.data() + code.size(), match);
    ESDCoraDocksManagerEx manager;
    auto flush = [&] { app.processEvents(); app.processEvents(); };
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
    QTextStream(stdout) << QJsonDocument(results).toJson(QJsonDocument::Compact) << '\n';
    for (const auto &value : results) if (!value.toBool()) return 1;
    return 0;
}

QWidget *makeBrightnessRow(QWidget *page) {
    auto *brightness = new QWidget(page);
    brightness->setObjectName("brightnessRow");
    auto *brightnessLayout = new QHBoxLayout(brightness);
    auto *nativeLabel = new QLabel("Brightness:", brightness);
    nativeLabel->setObjectName("lb_text1");
    auto *nativeSlider = new QSlider(Qt::Horizontal, brightness);
    nativeSlider->setObjectName("brightnessSliderbar");
    nativeSlider->setRange(0, 100);
    auto *nativeDarker = new QPushButton(brightness);
    nativeDarker->setObjectName("iconDarker");
    auto *nativeBrighter = new QPushButton(brightness);
    nativeBrighter->setObjectName("iconBrighter");
    brightnessLayout->addWidget(nativeLabel);
    brightnessLayout->addWidget(nativeDarker);
    brightnessLayout->addWidget(nativeSlider, 1);
    brightnessLayout->addWidget(nativeBrighter);
    return brightness;
}

bool waitFor(const std::function<bool()> &condition) {
    if (condition()) return true;
    QEventLoop loop;
    QTimer poll;
    QObject::connect(&poll, &QTimer::timeout, &loop, [&] {
        if (condition()) loop.quit();
    });
    poll.start(5);
    QTimer::singleShot(2500, &loop, &QEventLoop::quit);
    loop.exec();
    return condition();
}

int main(int argc, char **argv) {
    QApplication app(argc, argv);
    if (app.arguments().contains("--reconnect-contract")) return reconnectContract(app);
    QString token(40, 'x');
    QTcpServer server;
    if (!server.listen(QHostAddress::LocalHost, 0)) return 2;
    const QString endpoint = "http://127.0.0.1:" + QString::number(server.serverPort());
    QJsonArray requests;
    QJsonArray vibrationRequests;
    bool holdControlReplies = false;
    std::vector<std::function<void()>> heldControlReplies;
    QJsonArray fastInputRequests;
    QElapsedTimer fastInputClock;
    fastInputClock.start();
    bool firstFastInputReplySent = false;
    bool fractionalReportedBeforeOldReply = false;
    bool unlistedPresetServed = false;
    bool zeroPresetServed = false;
    qint64 firstFractionalReportAt = -1;
    qint64 fractionalRenewalAt = -1;
    QJsonObject state{{"serial", "HGMOCK000003"}, {"available", true}, {"connected", true},
                      {"knobBrightness", 64}, {"followDisplayBrightness", false},
                      {"capabilities", QJsonObject{{"vibration", true}}}, {"vibrationEnabled", QJsonValue::Null}};
    QObject::connect(&server, &QTcpServer::newConnection, &app, [&] {
        auto *socket = server.nextPendingConnection();
        auto buffer = std::make_shared<QByteArray>();
        QObject::connect(socket, &QTcpSocket::readyRead, &app, [&, socket, buffer] {
            buffer->append(socket->readAll());
            const int split = buffer->indexOf("\r\n\r\n");
            if (split < 0) return;
            const auto headers = buffer->left(split);
            int length = 0;
            bool authenticated = false;
            for (const auto &line : headers.split('\n')) {
                if (line.toLower().startsWith("content-length:")) length = line.mid(15).trimmed().toInt();
                if (line.toLower().startsWith("authorization:"))
                    authenticated = line.mid(14).trimmed() == "Bearer " + token.toUtf8();
            }
            if (buffer->size() < split + 4 + length) return;
            QJsonObject result;
            bool delayFastInputReply = false;
            const bool holdReply = holdControlReplies && headers.startsWith("POST /control ");
            if (headers.startsWith("GET /state")) {
                result = state;
                const auto intervalMs = state["fastInputIntervalMs"].toDouble(-1.0);
                if (intervalMs == 0.1) {
                    unlistedPresetServed = true;
                    state["fastInputIntervalMs"] = 0;
                } else if (intervalMs == 0) {
                    zeroPresetServed = true;
                }
            } else {
                auto payload = QJsonDocument::fromJson(buffer->mid(split + 4, length)).object();
                payload["authenticated"] = authenticated;
                if (payload["action"].toString() == "vibration") {
                    vibrationRequests.append(payload);
                    const bool accepted = authenticated && payload["serial"] == state["serial"] && payload["value"] == true;
                    if (accepted) state["vibrationEnabled"] = true;
                    result = QJsonObject{{"ok", accepted}, {"state", state}};
                } else if (payload["action"].toString() == "fastInputStatus") {
                    fastInputRequests.append(payload);
                    const auto intervalMs = payload["intervalMs"].toDouble(-1.0);
                    if (fastInputRequests.size() == 1 && intervalMs == 4) {
                        delayFastInputReply = true;
                        state["fastInputIntervalMs"] = 0.125;
                    } else if (intervalMs == 0.125 && firstFractionalReportAt < 0) {
                        firstFractionalReportAt = fastInputClock.elapsed();
                        fractionalReportedBeforeOldReply = !firstFastInputReplySent;
                    } else if (intervalMs == 0.125 && fractionalRenewalAt < 0) {
                        fractionalRenewalAt = fastInputClock.elapsed();
                        state["fastInputIntervalMs"] = 50;
                    } else if (intervalMs == 50) {
                        state["fastInputIntervalMs"] = 0.1;
                    }
                    result = QJsonObject{{"ok", authenticated}};
                } else {
                    requests.append(payload);
                    if (payload["action"].toString() == "knobBrightness") state["knobBrightness"] = payload["value"];
                    result = QJsonObject{{"ok", authenticated}};
                }
            }
            const auto body = QJsonDocument(result).toJson(QJsonDocument::Compact);
            const auto send = [socket = QPointer<QTcpSocket>(socket), body] {
                if (!socket) return;
                socket->write("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nConnection: close\r\nContent-Length: " +
                              QByteArray::number(body.size()) + "\r\n\r\n" + body);
                socket->disconnectFromHost();
            };
            if (delayFastInputReply) {
                QTimer::singleShot(2500, Qt::PreciseTimer, socket, [&, send] {
                    firstFastInputReplySent = true;
                    send();
                });
            } else if (holdReply) heldControlReplies.push_back(send);
            else send();
        });
        QObject::connect(socket, &QTcpSocket::disconnected, socket, &QObject::deleteLater);
    });
    QTemporaryDir runtimeDirectory;
    const auto runtimePath = runtimeDirectory.filePath("runtime.json");
    QWidget window;
    window.setObjectName("MainWindow");
    auto *layout = new QVBoxLayout(&window);
    auto *nameRow = new QWidget(&window);
    nameRow->setObjectName("deviceNameRow");
    auto *nameLayout = new QHBoxLayout(nameRow);
    nameLayout->setContentsMargins(12, 0, 0, 0);
    nameLayout->setSpacing(0);
    auto *nameLabel = new QLabel("Device name:", nameRow);
    nameLabel->setObjectName("lb_deviceNameText");
    nameLabel->setFixedWidth(182);
    auto *nameEdit = new QLineEdit("Stream Deck X", nameRow);
    nameEdit->setObjectName("le_deviceNameValue");
    nameEdit->setMinimumWidth(163);
    nameLayout->addWidget(nameLabel);
    nameLayout->addSpacing(22);
    nameLayout->addWidget(nameEdit);
    nameLayout->addStretch(1);
    auto *serialRow = new QWidget(&window);
    serialRow->setObjectName("serialNumberRow");
    auto *serialLayout = new QHBoxLayout(serialRow);
    auto *serial = new QPushButton("REAL-ELGATO-123", serialRow);
    serial->setObjectName("lb_SNValue");
    serialLayout->addWidget(serial);
    auto *brightness = makeBrightnessRow(&window);
    auto *firmwareRow = new QWidget(&window);
    auto *firmwareLayout = new QHBoxLayout(firmwareRow);
    auto *firmware = new QPushButton("Update firmware", firmwareRow);
    firmware->setObjectName("clb_updateFW");
    firmware->setMinimumSize(80, 24);
    firmware->setMaximumSize(200, 40);
    firmwareLayout->addWidget(firmware);
    layout->addWidget(nameRow);
    layout->addWidget(brightness);
    layout->addWidget(firmwareRow);
    layout->addWidget(serialRow);
    auto *combo = new ESDDeviceComboBox(&window);
    combo->setObjectName("cb_devices");
    auto *discovery = new QAction("Add Network Device…", combo);
    int discoveryCount = 0;
    QPointer<QDialog> discoveryDialog;
    QObject::connect(discovery, &QAction::triggered, &app, [&] {
        ++discoveryCount;
        auto *dialog = new QDialog(&window);
        dialog->setObjectName("ESDCoraPairingDialog");
        discoveryDialog = dialog;
        dialog->show();
    });
    window.resize(742, window.sizeHint().height());
    window.show();
    auto *extension = new NativeUi(QJsonObject{{"endpoint", endpoint}, {"token", token}, {"serial", "HGMOCK000003"}});
    QJsonObject results;
    QTimer::singleShot(300, &app, [&] {
        results["realDeviceUntouched"] = window.findChild<QWidget *>("hellgatoKnobBrightnessRow") == nullptr &&
                                          firmware->minimumSize() == QSize(80, 24) && firmware->isEnabled();
        serial->setText("HGMOCK000003");
    });
    QTimer::singleShot(1500, &app, [&] {
        auto *row = window.findChild<QWidget *>("hellgatoKnobBrightnessRow");
        auto *slider = window.findChild<QSlider *>("hellgatoKnobBrightness");
        auto *vibration = window.findChild<QWidget *>("hellgatoVibrationRow");
        const auto *on = window.findChild<QPushButton *>("hellgatoVibrationOn");
        const auto *off = window.findChild<QPushButton *>("hellgatoVibrationOff");
        const auto *vibrationState = window.findChild<QLabel *>("hellgatoVibrationState");
        results["insertedBelowNativeBrightness"] = row && layout->indexOf(row) == layout->indexOf(brightness) + 1;
        results["stateLoaded"] = slider && slider->isEnabled() && slider->value() == 64;
        results["firmwareCollapsedOnlyForVirtual"] = firmware->maximumSize() == QSize(0, 0);
        results["vibrationBelowKnobBrightnessWithUnknownState"] = row && vibration && vibration->isVisible() &&
            layout->indexOf(vibration) == layout->indexOf(row) + 1 && on && off && on->isEnabled() && off->isEnabled() &&
            !on->isChecked() && !off->isChecked() && vibrationRequests.isEmpty();
        const auto left = [&window](const QWidget *widget) { return widget->mapTo(&window, QPoint()).x(); };
        results["vibrationStartsAtDeviceNameColumn"] = on && window.width() == 742 && left(on) == left(nameEdit);
        results["unknownVibrationStateFollowsButtons"] = off && vibrationState && vibrationState->isVisible() &&
            left(vibrationState) >= left(off) + off->width();
        window.resize(882, window.height());
        QTimer::singleShot(0, &app, [&, on, left] {
            results["vibrationKeepsDeviceNameAlignmentAfterResize"] = on && window.width() == 882 && left(on) == left(nameEdit);
        });
        if (slider) slider->setValue(37);
    });
    QTimer::singleShot(2300, &app, [&] {
        results["authenticatedControl"] = requests.size() == 1 && requests[0].toObject()["authenticated"].toBool() &&
                                           requests[0].toObject()["serial"].toString() == "HGMOCK000003" &&
                                           requests[0].toObject()["action"].toString() == "knobBrightness" &&
                                           requests[0].toObject()["value"].toInt() == 37;
        serial->setText("REAL-ELGATO-123");
    });
    QTimer::singleShot(2600, &app, [&] {
        auto *row = window.findChild<QWidget *>("hellgatoKnobBrightnessRow");
        const auto *vibration = window.findChild<QWidget *>("hellgatoVibrationRow");
        results["realDeviceRestored"] = row && row->isHidden() && firmware->minimumSize() == QSize(80, 24) &&
                                        firmware->maximumSize() == QSize(200, 40) && firmware->isEnabled();
        results["realDeviceHasNoVibrationControl"] = vibration && vibration->isHidden() && !vibration->isEnabled();
        auto *slider = window.findChild<QSlider *>("hellgatoKnobBrightness");
        if (slider) slider->setValue(99);
    });
    QTimer::singleShot(3000, &app, [&] {
        results["realDeviceCannotPost"] = requests.size() == 1;
        serial->setText("HGMOCK000004");
    });
    QTimer::singleShot(3300, &app, [&] {
        auto *row = window.findChild<QWidget *>("hellgatoKnobBrightnessRow");
        results["anotherVirtualSerialUntouched"] = row && row->isHidden() && firmware->minimumSize() == QSize(80, 24) &&
                                                   firmware->maximumSize() == QSize(200, 40);
        serial->setText("HGMOCK000003");
        token = QString(40, 'y');
        QFile runtime(runtimePath);
        if (runtime.open(QIODevice::WriteOnly))
            runtime.write(QJsonDocument(QJsonObject{{"endpoint", endpoint}, {"token", token}}).toJson());
        runtime.close();
        extension->configure(QJsonObject{{"endpoint", endpoint}, {"token", token}, {"serial", "HGMOCK000003"},
                                         {"runtimeConfig", runtimePath}});
    });
    QTimer::singleShot(4100, &app, [&] {
        results["reconfigurationKeepsOneRow"] = window.findChildren<QWidget *>("hellgatoKnobBrightnessRow").size() == 1;
        auto *slider = window.findChild<QSlider *>("hellgatoKnobBrightness");
        results["reconfigurationLoadsState"] = slider && slider->isEnabled() && slider->value() == 37;
        if (slider) slider->setValue(42);
    });
    QTimer::singleShot(4600, &app, [&] {
        results["reconfigurationUsesNewToken"] = requests.size() == 2 && requests[1].toObject()["authenticated"].toBool() &&
                                                 requests[1].toObject()["value"].toInt() == 42;
        auto *dialog = new QDialog(&window);
        dialog->setObjectName("ESDCoraPairingDialog");
        discoveryDialog = dialog;
        dialog->show();
        state["hostConnected"] = false;
        auto *on = window.findChild<QPushButton *>("hellgatoVibrationOn");
        auto *off = window.findChild<QPushButton *>("hellgatoVibrationOff");
        if (on) on->click();
        results["vibrationBlocksAdditionalChangesWhileSending"] = on && off && !on->isEnabled() && !off->isEnabled() &&
            !on->isChecked() && !off->isChecked();
        if (off) off->click();
    });
    QTimer::singleShot(5200, &app, [&] {
        const auto submitted = vibrationRequests.size() == 1 ? vibrationRequests[0].toObject() : QJsonObject();
        const auto *on = window.findChild<QPushButton *>("hellgatoVibrationOn");
        auto *off = window.findChild<QPushButton *>("hellgatoVibrationOff");
        const auto *vibrationState = window.findChild<QLabel *>("hellgatoVibrationState");
        results["vibrationOnRequiresAcknowledgement"] = on && off && on->isChecked() && !off->isChecked() &&
            on->isEnabled() && off->isEnabled() && submitted["authenticated"].toBool() &&
            submitted["serial"].toString() == "HGMOCK000003" && submitted["value"] == true;
        results["knownVibrationStateHidesIndicator"] = vibrationState && vibrationState->isHidden();
        if (off) off->click();
    });
    QTimer::singleShot(5800, &app, [&] {
        results["defaultLeavesNativePairingToUser"] = discoveryCount == 0 && discoveryDialog && discoveryDialog->isVisible();
        const auto rejected = vibrationRequests.size() == 2 ? vibrationRequests[1].toObject() : QJsonObject();
        const auto *on = window.findChild<QPushButton *>("hellgatoVibrationOn");
        const auto *off = window.findChild<QPushButton *>("hellgatoVibrationOff");
        results["vibrationRejectionKeepsLastAcknowledgedState"] = on && off && on->isChecked() && !off->isChecked() &&
            on->isEnabled() && off->isEnabled() && rejected["authenticated"].toBool() && rejected["value"] == false;
        state["hostConnected"] = true;
        state["connected"] = false;
        state["capabilities"] = QJsonObject{{"vibration", false}};
        state["vibrationEnabled"] = QJsonValue::Null;
        state["fastInputIntervalMs"] = 4;
    });
    QTimer::singleShot(7700, &app, [&] {
        results["nativePairingDialogNotClosed"] = discoveryCount == 0 && discoveryDialog && discoveryDialog->isVisible();
        const auto status = fastInputRequests.at(0).toObject();
        results["fastInputRejectsUnverifiedHost"] = status["authenticated"].toBool() &&
            status["status"].toString() == "unsupported" && status["intervalMs"].toDouble(-1.0) == 4;
        const auto *vibration = window.findChild<QWidget *>("hellgatoVibrationRow");
        results["disconnectionHidesVibrationControls"] = vibration && vibration->isHidden() && !vibration->isEnabled();
        state["connected"] = true;
        state["capabilities"] = QJsonObject{{"vibration", true}};
    });
    QTimer::singleShot(14400, &app, [&] {
        const auto fractional = fastInputRequests.at(1).toObject();
        const auto stock = fastInputRequests.at(3).toObject();
        results["fastInputReportsFractionalIntervalWhileOldReplyPending"] = fractionalReportedBeforeOldReply &&
            fractional["authenticated"].toBool() && fractional["status"].toString() == "unsupported" &&
            fractional["intervalMs"].toDouble(-1.0) == 0.125;
        results["fastInputRenewsUnchangedStatusDespiteStaleReply"] = firstFastInputReplySent &&
            fractionalRenewalAt - firstFractionalReportAt >= 3000 && fractionalRenewalAt - firstFractionalReportAt < 4200 &&
            fractional == fastInputRequests.at(2).toObject();
        results["fastInputReportsStockInterval"] = stock["authenticated"].toBool() &&
            stock["status"].toString() == "unsupported" && stock["intervalMs"].toDouble(-1.0) == 50;
        results["fastInputIgnoresUnlistedPresets"] = unlistedPresetServed && zeroPresetServed && fastInputRequests.size() == 4;
        auto *on = window.findChild<QPushButton *>("hellgatoVibrationOn");
        auto *off = window.findChild<QPushButton *>("hellgatoVibrationOff");
        results["newVibrationSessionHasUnknownState"] = on && off && on->isVisible() && off->isVisible() &&
            on->isEnabled() && off->isEnabled() && !on->isChecked() && !off->isChecked();
        holdControlReplies = true;
        if (off) off->click();
        const bool firstHeld = waitFor([&] { return heldControlReplies.size() == 1; });
        state["serial"] = "HGMOCK000004";
        serial->setText("HGMOCK000004");
        const bool nextReady = waitFor([&] { return on && on->isEnabled(); });
        if (nextReady) on->click();
        const bool secondHeld = waitFor([&] { return heldControlReplies.size() == 2; });
        results["deviceChangeAcceptsVibrationWhilePreviousReplyIsPending"] = firstHeld && nextReady && secondHeld &&
            vibrationRequests.last().toObject()["serial"] == "HGMOCK000004";
        if (secondHeld) {
            auto *network = extension->findChild<QNetworkAccessManager *>();
            int completed = 0;
            const auto connection = QObject::connect(network, &QNetworkAccessManager::finished, &app, [&](QNetworkReply *reply) {
                if (reply->url().path() == "/control") ++completed;
            });
            heldControlReplies[0]();
            results["staleVibrationReplyPreservesNewRequest"] = waitFor([&] { return completed == 1; }) &&
                !on->isEnabled();
            heldControlReplies[1]();
            results["newDeviceAcknowledgesVibration"] = waitFor([&] { return completed == 2 && on->isEnabled(); }) &&
                on->isChecked();
            QObject::disconnect(connection);
        }
        heldControlReplies.clear();
        const auto baseline = extension->controlRecordCount();
        bool released = true;
        for (int iteration = 0; iteration < 3; ++iteration) {
            auto page = std::make_unique<QWidget>();
            auto *pageLayout = new QVBoxLayout(page.get());
            pageLayout->addWidget(makeBrightnessRow(page.get()));
            auto *deviceSerial = new QLabel(serial->text(), page.get());
            deviceSerial->setObjectName("lb_SNValue");
            pageLayout->addWidget(deviceSerial);
            page->show();
            released = waitFor([&] { return extension->controlRecordCount() == baseline + 1; }) && released;
            if (iteration == 0) {
                auto *slider = page->findChild<QSlider *>("hellgatoKnobBrightness");
                auto *button = page->findChild<QPushButton *>("hellgatoVibrationOff");
                if (slider) slider->setValue(38);
                if (button) button->click();
                results["pageClosedWithBothControlsPending"] = waitFor([&] { return heldControlReplies.size() == 2; });
            }
            page.reset();
            released = released && extension->controlRecordCount() == baseline;
            if (!heldControlReplies.empty()) {
                for (const auto &send : heldControlReplies) send();
                heldControlReplies.clear();
                results["closedPageRepliesRestoreLiveControls"] = waitFor([&] {
                    const auto *slider = window.findChild<QSlider *>("hellgatoKnobBrightness");
                    return on && on->isEnabled() && slider && slider->value() == 38;
                });
            }
        }
        results["destroyedSettingsPagesReleaseRecords"] = released;
        auto *slider = window.findChild<QSlider *>("hellgatoKnobBrightness");
        auto *network = extension->findChild<QNetworkAccessManager *>();
        const auto initialRequestCount = requests.size();
        int brightnessReplies = 0;
        int stateReplies = 0;
        const auto connection = QObject::connect(network, &QNetworkAccessManager::finished, &app, [&](QNetworkReply *reply) {
            if (reply->url().path() == "/control") ++brightnessReplies;
            if (reply->url().path() == "/state") ++stateReplies;
        });
        if (slider) slider->setValue(41);
        const bool oldRequest = waitFor([&] { return heldControlReplies.size() == 1; });
        state["serial"] = "HGMOCK000005";
        state["knobBrightness"] = 59;
        serial->setText("HGMOCK000005");
        const bool deviceReady = waitFor([&] { return slider && slider->isEnabled() && slider->value() == 59; });
        if (deviceReady) slider->setValue(42);
        const bool newRequest = waitFor([&] { return heldControlReplies.size() == 2; });
        results["deviceSwitchSendsBrightnessBeforeOldReply"] = oldRequest && newRequest && brightnessReplies == 0 &&
            requests.last().toObject()["serial"] == "HGMOCK000005" && requests.last().toObject()["value"] == 42;
        bool latestEditSent = false;
        if (newRequest && deviceReady) {
            heldControlReplies[0]();
            const bool oldFinished = waitFor([&] { return brightnessReplies == 1; });
            slider->setValue(43);
            const int previousStateReplies = stateReplies;
            const bool refreshed = waitFor([&] { return stateReplies > previousStateReplies; });
            slider->setValue(44);
            heldControlReplies[1]();
            const bool nextSent = waitFor([&] { return heldControlReplies.size() >= 3; });
            const auto latest = requests.at(initialRequestCount + 2).toObject();
            latestEditSent = oldFinished && refreshed && nextSent && latest["serial"] == "HGMOCK000005" &&
                latest["value"] == 44 && latest["persist"] == true;
        }
        results["newDeviceCoalescesBrightnessAfterOldReply"] = latestEditSent;
        QObject::disconnect(connection);
        holdControlReplies = false;
        serial->setText("HGMOCK000003");
        delete extension;
        extension = nullptr;
        state["serial"] = "HGMOCK000003";
        state["hostModelId"] = "SDOG00001";
        state["knobBrightnessSupported"] = true;
        state["available"] = false;
        state["connected"] = false;
        state["knobBrightness"] = 42;
        auto *temporary = new QTemporaryDir();
        QObject::connect(&app, &QCoreApplication::aboutToQuit, [temporary] { delete temporary; });
        const auto save = [](const QString &path, const QByteArray &bytes) {
            QFile file(path);
            return file.open(QIODevice::WriteOnly) && file.write(bytes) == bytes.size();
        };
        const auto runtimePath = temporary->filePath("runtime.json");
        save(runtimePath, QJsonDocument(QJsonObject{{"endpoint", endpoint}, {"token", token}}).toJson());
        const auto preparedPath = temporary->filePath("HellgatoNativeUi.json");
        save(preparedPath, QJsonDocument(QJsonObject{{"schemaVersion", 1}, {"runtimeConfig", runtimePath}}).toJson());
        QByteArray lineup(12 + 128 + 112, '\0');
        std::memcpy(lineup.data(), "HGLINE1\0", 8);
        lineup[8] = 1;
        std::memcpy(lineup.data() + 12, "SDOG00001", 9);
        lineup[12 + 87] = 1;
        save(temporary->filePath("HellgatoLineup.bin"), lineup);
        const auto path = preparedPath.toStdWString();
        results["preparedInitializationQueued"] = HellgatoInitializePrepared(const_cast<wchar_t *>(path.c_str())) == 0;
        QTimer::singleShot(1500, &app, [&, temporary, save, runtimePath, preparedPath] {
            auto *row = window.findChild<QWidget *>("hellgatoKnobBrightnessRow");
            auto *slider = window.findChild<QSlider *>("hellgatoKnobBrightness");
            results["preparedUiRestoresWithoutPhysicalReconnect"] = row && row->isVisible() && slider &&
                !slider->isEnabled() && slider->value() == 42;
            state["hostModelId"] = "SDOG00002";
            QTimer::singleShot(1200, &app, [&, save, runtimePath, preparedPath] {
                auto *row = window.findChild<QWidget *>("hellgatoKnobBrightnessRow");
                results["undeclaredModelHasNoSlider"] = row && !row->isVisible();
                state["hostModelId"] = "SDOG00001";
                state["available"] = true;
                state["connected"] = true;
                token = QString(40, 'z');
                save(runtimePath, QJsonDocument(QJsonObject{{"endpoint", endpoint}, {"token", token}}).toJson());
                QTimer::singleShot(1200, &app, [&, preparedPath] {
                    auto *slider = window.findChild<QSlider *>("hellgatoKnobBrightness");
                    results["preparedUiRefreshesRuntimeToken"] = slider && slider->isEnabled() && slider->value() == 42;
                    const auto path = preparedPath.toStdWString();
                    HellgatoInitializePrepared(const_cast<wchar_t *>(path.c_str()));
                    QTimer::singleShot(1200, &app, [&] {
                        results["preparedReinitializationKeepsOneRow"] = window.findChildren<QWidget *>("hellgatoKnobBrightnessRow").size() == 1 &&
                            window.findChildren<QWidget *>("hellgatoVibrationRow").size() == 1;
                        QTextStream(stdout) << QJsonDocument(results).toJson(QJsonDocument::Compact) << '\n';
                        bool passed = true;
                        for (const auto &value : results) if (!value.toBool()) passed = false;
                        app.exit(passed ? 0 : 1);
                    });
                });
            });
        });
    });
    return app.exec();
}

#include "test_host.moc"
