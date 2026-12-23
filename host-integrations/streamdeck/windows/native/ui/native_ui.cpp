#include <windows.h>
#include <optional>

#include <QApplication>
#include <QComboBox>
#include <QFile>
#include <QFileInfo>
#include <QDir>
#include <QElapsedTimer>
#include <QHBoxLayout>
#include <QJsonArray>
#include <QJsonDocument>
#include <QJsonObject>
#include <QLabel>
#include <QLineEdit>
#include <QMetaMethod>
#include <QMetaProperty>
#include <QNetworkAccessManager>
#include <QNetworkReply>
#include <QNetworkRequest>
#include <QPalette>
#include <QPointer>
#include <QPushButton>
#include <QRegularExpression>
#include <QSaveFile>
#include <QSignalBlocker>
#include <QSlider>
#include <QStyleOptionButton>
#include <QTimer>
#include <QVBoxLayout>

#include <cstring>
#include <list>
#include <memory>

#include "fast_input_interval.h"
#include "local_dock_reconnect.h"

namespace {
QJsonObject inspectObject(QObject *object, int depth) {
    QJsonObject entry{{"class", object->metaObject()->className()}, {"name", object->objectName()}};
    const auto *meta = object->metaObject();
    QJsonObject properties;
    for (int index = 0; index < meta->propertyCount(); ++index) {
        const auto property = meta->property(index);
        const auto value = property.read(object);
        if (value.typeId() == QMetaType::QString || value.typeId() == QMetaType::Bool || value.typeId() == QMetaType::Int)
            properties[property.name()] = QJsonValue::fromVariant(value);
    }
    entry["properties"] = properties;
    if (auto *combo = qobject_cast<QComboBox *>(object)) {
        QJsonArray items;
        for (int index = 0; index < combo->count(); ++index) {
            QJsonObject item{{"text", combo->itemText(index)}};
            QJsonObject roles;
            for (int role = Qt::UserRole; role < Qt::UserRole + 12; ++role)
                if (combo->itemData(index, role).isValid()) roles[QString::number(role)] = combo->itemData(index, role).toString();
            item["data"] = roles;
            items.append(item);
        }
        entry["items"] = items;
    }
    if (auto *widget = qobject_cast<QWidget *>(object)) {
        entry["visible"] = widget->isVisible();
        entry["width"] = widget->width();
        entry["height"] = widget->height();
        if (widget->layout()) entry["layout"] = widget->layout()->metaObject()->className();
    }
    if (meta->className()[0] != 'Q') {
        QJsonArray methods;
        for (int index = meta->methodOffset(); index < meta->methodCount(); ++index)
            methods.append(QString::fromLatin1(meta->method(index).methodSignature()));
        entry["methods"] = methods;
    }
    if (depth < 14) {
        QJsonArray children;
        for (auto *child : object->children()) children.append(inspectObject(child, depth + 1));
        entry["children"] = children;
    }
    return entry;
}

void writeDiagnostics(const QString &path) {
    QJsonArray windows;
    for (auto *window : QApplication::topLevelWidgets())
        if (!window->parentWidget()) windows.append(inspectObject(window, 0));
    QSaveFile output(path);
    if (output.open(QIODevice::WriteOnly)) {
        output.write(QJsonDocument(QJsonObject{{"qtVersion", qVersion()}, {"windows", windows}}).toJson());
        output.commit();
    }
}

void copyAppearance(QWidget *target, QWidget *source) {
    target->setFont(source->font());
    target->setPalette(source->palette());
    target->setStyleSheet(source->styleSheet());
    target->setSizePolicy(source->sizePolicy());
    target->setMinimumSize(source->minimumSize());
    target->setMaximumSize(source->maximumSize());
    target->setFocusPolicy(source->focusPolicy());
    target->setCursor(source->cursor());
    target->setMouseTracking(source->hasMouseTracking());
}

void copySpacer(QHBoxLayout *layout, QSpacerItem *source, int stretch) {
    layout->addSpacerItem(new QSpacerItem(source->sizeHint().width(), source->sizeHint().height(),
        source->sizePolicy().horizontalPolicy(), source->sizePolicy().verticalPolicy()));
    layout->setStretch(layout->count() - 1, stretch);
}

int controlColumn(QHBoxLayout *layout, QLabel *label, QWidget *field) {
    if (!layout || !label || !field) return -1;
    const int labelIndex = layout->indexOf(label);
    const int fieldIndex = layout->indexOf(field);
    if (labelIndex < 0 || labelIndex >= fieldIndex) return -1;
    for (int index = 0; index < fieldIndex; ++index) {
        if (index != labelIndex && !layout->itemAt(index)->spacerItem()) return -1;
    }
    return fieldIndex;
}

int parseFastInputIntervalUs(const QJsonValue &value) {
    const auto intervalMs = value.toDouble(-1.0);
    for (const auto intervalUs : FastInputInterval::supportedIntervalsUs)
        if (intervalMs == intervalUs / 1000.0) return intervalUs;
    return -1;
}

const QJsonObject &editorCatalogs() {
    static constexpr unsigned char bytes[] = {
#include "editor_catalogs.inc"
    };
    static const auto catalogs = QJsonDocument::fromJson(
        QByteArray::fromRawData(reinterpret_cast<const char *>(bytes), sizeof(bytes))).object();
    return catalogs;
}

QJsonObject editorText() {
    // Stream Deck's active Qt catalog supplies this code. Its English catalog omits the key.
    auto language = QCoreApplication::translate("EGQTApplicationInformation", "LOCALIZED_LANGUAGE_CODE");
    if (language == "zh_CN") language = "zh-Hans";
    else if (language == "zh_TW") language = "zh-Hant";
    const auto &catalogs = editorCatalogs();
    return catalogs.value(language.replace('_', '-')).toObject(catalogs.value("en").toObject());
}

struct DeviceControls : QObject {
    QPointer<QWidget> page;
    QPointer<QWidget> brightness;
    QPointer<QSlider> slider;
    QPointer<QLabel> label;
    QPointer<QWidget> vibration;
    QPointer<QLabel> vibrationLabel;
    QPointer<QPushButton> vibrationOn;
    QPointer<QPushButton> vibrationOff;
    QPointer<QLabel> vibrationState;
    QPointer<QWidget> firmwareButton;
    QSize firmwareMinimum;
    QSize firmwareMaximum;
    bool firmwareCollapsed = false;
    bool editing = false;
    bool vibrationError = false;
    int pendingValue = -1;
    bool pendingPersist = false;
};

class NativeUi : public QObject {
public:
    explicit NativeUi(const QJsonObject &config) : QObject(qApp), config_(config), network_(this), reconnect_(this) {
        clock_.start();
        setObjectName("hellgatoNativeBrightnessRowV2");
        qApp->installEventFilter(this);
        auto *timer = new QTimer(this);
        connect(timer, &QTimer::timeout, this, [this] { refresh(); });
        timer->start(150);
        auto *commands = new QTimer(this);
        commands->setTimerType(Qt::PreciseTimer);
        connect(commands, &QTimer::timeout, this, [this] { flushControl(); });
        commands->start(33);
        refresh();
        readState();
    }

    ~NativeUi() override {
        for (const auto &entry : controls_) {
            restoreFirmware(entry.get());
            if (entry->brightness) entry->brightness->deleteLater();
            if (entry->vibration) entry->vibration->deleteLater();
        }
    }

#ifdef HELLGATO_NATIVE_UI_TEST
    std::size_t controlRecordCount() const { return controls_.size(); }
#endif

    void configure(const QJsonObject &config) {
        config_ = config;
        resetDeviceState();
        refresh();
        readState();
    }

private:
    void resetDeviceState() {
        ++configEpoch_;
        revokeFastInput();
        state_ = QJsonObject();
        vibrationSelection_.reset();
        brightnessPending_ = false;
        for (const auto &entry : controls_) {
            entry->pendingValue = -1;
            entry->editing = false;
            entry->vibrationError = false;
        }
    }

    QString selectedSerial(QWidget *page) const {
        auto *label = page ? page->findChild<QObject *>("lb_SNValue") : nullptr;
        const auto value = label ? label->property("text") : QVariant();
        return value.typeId() == QMetaType::QString ? value.toString().trimmed() : QString();
    }

    bool selected(QWidget *page) const { return selectedSerial(page) == config_["serial"].toString(); }
    bool knobSupported() const {
        if (!config_.contains("preparedModels")) return true;
        return state_["serial"] == config_["serial"] && state_["knobBrightnessSupported"].toBool() &&
            config_["preparedModels"].toObject()[state_["hostModelId"].toString()].toBool();
    }
    bool ready() const {
        return state_["serial"].toString() == config_["serial"].toString() &&
               state_["available"].toBool() && state_["connected"].toBool();
    }

    bool vibrationReady() const {
        return state_["serial"].toString() == config_["serial"].toString() &&
               state_["connected"].toBool() && state_["capabilities"].toObject()["vibration"].toBool();
    }

    bool eventFilter(QObject *object, QEvent *event) override {
        if (object->objectName() != "clb_updateFW" && object->objectName() != "lb_fwVerText") return false;
        auto *widget = qobject_cast<QWidget *>(object);
        auto *page = widget ? widget->parentWidget() : nullptr;
        while (page && !page->findChild<QObject *>("lb_SNValue", Qt::FindDirectChildrenOnly)) {
            if (page->findChild<QWidget *>("serialNumberRow", Qt::FindDirectChildrenOnly)) break;
            page = page->parentWidget();
        }
        if (!selected(page)) return false;
        switch (event->type()) {
        case QEvent::MouseButtonPress:
        case QEvent::MouseButtonRelease:
        case QEvent::MouseButtonDblClick:
        case QEvent::KeyPress:
        case QEvent::KeyRelease:
        case QEvent::Shortcut:
            return true;
        default:
            return false;
        }
    }

    QNetworkRequest request(const QString &path) const {
        QNetworkRequest result(QUrl(config_["endpoint"].toString() + path));
        result.setRawHeader("Authorization", "Bearer " + config_["token"].toString().toUtf8());
        result.setHeader(QNetworkRequest::ContentTypeHeader, "application/json");
        result.setTransferTimeout(3000);
        result.setAttribute(QNetworkRequest::RedirectPolicyAttribute, QNetworkRequest::ManualRedirectPolicy);
        return result;
    }

    void readState() {
        if (statePending_) return;
        statePending_ = true;
        const auto epoch = configEpoch_;
        const auto vibrationRevision = vibrationRevision_;
        const auto route = config_.contains("preparedModels")
            ? QStringLiteral("/state?serial=") + config_["serial"].toString() : QStringLiteral("/state");
        auto *reply = network_.get(request(route));
        connect(reply, &QNetworkReply::finished, this, [this, reply, epoch, vibrationRevision] {
            statePending_ = false;
            if (epoch != configEpoch_ || vibrationRevision != vibrationRevision_) {
                reply->deleteLater();
                readState();
                return;
            }
            const auto document = QJsonDocument::fromJson(reply->readAll());
            state_ = reply->error() == QNetworkReply::NoError &&
                reply->attribute(QNetworkRequest::HttpStatusCodeAttribute).toInt() == 200 && document.isObject()
                ? document.object() : QJsonObject();
            reply->deleteLater();
            syncFastInput();
            syncControls();
        });
    }

    void revokeFastInput() {
        fastInputLeaseUntil_ = 0;
        if (fastInputIntervalUs_ != -1) {
            ++fastInputReportRevision_;
            fastInputIntervalUs_ = -1;
            fastInputStatus_.clear();
            fastInputStatusPending_ = false;
            nextFastInputReportAt_ = 0;
        }
        fastInput_.restore();
    }

    void syncFastInput() {
        const auto intervalUs = parseFastInputIntervalUs(state_["fastInputIntervalMs"]);
        if (config_["diagnosticsOnly"].toBool() || intervalUs < 0) {
            revokeFastInput();
            return;
        }
        fastInputLeaseUntil_ = clock_.elapsed() + 4200;
        const auto status = QString::fromLatin1(fastInput_.update(intervalUs));
        if (fastInputIntervalUs_ != intervalUs || fastInputStatus_ != status) {
            ++fastInputReportRevision_;
            fastInputIntervalUs_ = intervalUs;
            fastInputStatus_ = status;
            fastInputStatusPending_ = false;
            nextFastInputReportAt_ = 0;
        }
        if (fastInputStatusPending_ || clock_.elapsed() < nextFastInputReportAt_) return;

        fastInputStatusPending_ = true;
        const auto revision = fastInputReportRevision_;
        const QJsonObject payload{{"action", "fastInputStatus"}, {"status", status}, {"intervalMs", intervalUs / 1000.0}};
        auto *reply = network_.post(request("/control"), QJsonDocument(payload).toJson(QJsonDocument::Compact));
        connect(reply, &QNetworkReply::finished, this, [this, reply, revision] {
            reply->deleteLater();
            if (revision != fastInputReportRevision_) return;
            fastInputStatusPending_ = false;
            if (clock_.elapsed() < fastInputLeaseUntil_ && reply->error() == QNetworkReply::NoError &&
                reply->attribute(QNetworkRequest::HttpStatusCodeAttribute).toInt() == 200 &&
                QJsonDocument::fromJson(reply->readAll()).object()["ok"].toBool()) {
                nextFastInputReportAt_ = clock_.elapsed() + 3000;
            }
        });
    }

    void queueControl(DeviceControls *entry, int value, bool persist) {
        if (!entry->page || !selected(entry->page) || !knobSupported() || !ready()) return;
        entry->pendingValue = value;
        entry->pendingPersist = persist;
        entry->editing = true;
    }

    void flushControl() {
        if (brightnessPending_ || !knobSupported() || !ready()) return;
        for (const auto &controls : controls_) {
            auto *entry = controls.get();
            if (!entry->page || !selected(entry->page) || entry->pendingValue < 0) continue;
            const int value = entry->pendingValue;
            const bool persist = entry->pendingPersist;
            entry->pendingValue = -1;
            brightnessPending_ = true;
            QJsonObject payload{{"serial", config_["serial"]}, {"action", "knobBrightness"},
                                {"value", value}, {"persist", persist}};
            auto *reply = network_.post(request("/control"), QJsonDocument(payload).toJson(QJsonDocument::Compact));
            const auto epoch = configEpoch_;
            connect(reply, &QNetworkReply::finished, this, [this, reply, entry = QPointer<DeviceControls>(entry), value, persist, epoch] {
                if (epoch != configEpoch_) {
                    reply->deleteLater();
                    return;
                }
                const auto result = QJsonDocument::fromJson(reply->readAll()).object();
                const bool success = reply->error() == QNetworkReply::NoError && result["ok"].toBool();
                brightnessPending_ = false;
                if (entry && entry->brightness) {
                    entry->brightness->setToolTip(success ? QString() : editorText()["editor_knob_brightness_error"].toString());
                }
                if (entry && entry->slider && !entry->slider->isSliderDown() && entry->pendingValue < 0 &&
                    (!success || (persist && entry->slider->value() == value))) entry->editing = false;
                reply->deleteLater();
                if (persist || !success) readState();
            });
            break;
        }
    }

    class VibrationButton final : public QPushButton {
    public:
        using QPushButton::QPushButton;
    protected:
        // The pair shares one selection, including while a write is in flight.
        void nextCheckState() override {}
        void initStyleOption(QStyleOptionButton *option) const override {
            QPushButton::initStyleOption(option);
            option->state &= ~(QStyle::State_Sunken | QStyle::State_MouseOver);
            if (!isFlat() && !isChecked()) option->state |= QStyle::State_Raised;
        }
    };

    void setVibration(DeviceControls *entry, bool enabled) {
        if (!entry->page || !selected(entry->page) || !vibrationReady()) return;
        const bool pending = vibrationSelection_.has_value();
        vibrationSelection_ = enabled;
        entry->vibrationError = false;
        syncControls();
        if (pending) return;
        const auto epoch = configEpoch_;
        const QJsonObject payload{{"serial", config_["serial"]}, {"action", "vibration"}, {"value", enabled}};
        auto *reply = network_.post(request("/control"), QJsonDocument(payload).toJson(QJsonDocument::Compact));
        connect(reply, &QNetworkReply::finished, this, [this, reply, entry = QPointer<DeviceControls>(entry), epoch, enabled] {
            const auto result = QJsonDocument::fromJson(reply->readAll()).object();
            const bool success = reply->error() == QNetworkReply::NoError &&
                reply->attribute(QNetworkRequest::HttpStatusCodeAttribute).toInt() == 200 && result["ok"].toBool();
            reply->deleteLater();
            if (epoch != configEpoch_) return;
            const auto latest = vibrationSelection_;
            vibrationSelection_.reset();
            if (success) {
                ++vibrationRevision_;
                const auto confirmed = result["state"].toObject();
                if (vibrationReady() && confirmed["serial"] == config_["serial"] &&
                    confirmed["capabilities"].toObject()["vibration"].toBool() && confirmed["vibrationEnabled"].isBool())
                    state_["vibrationEnabled"] = confirmed["vibrationEnabled"];
            } else if (entry && entry->page && selected(entry->page) && vibrationReady()) {
                entry->vibrationError = true;
            }
            if (entry && latest && *latest != enabled && entry->page && selected(entry->page) && vibrationReady()) {
                setVibration(entry, *latest);
                return;
            }
            syncControls();
            readState();
        });
    }

    void install(QWidget *page, QWidget *sourceRow, QVBoxLayout *parentLayout) {
        auto *sourceLayout = qobject_cast<QHBoxLayout *>(sourceRow->layout());
        auto *sourceSlider = sourceRow->findChild<QSlider *>("brightnessSliderbar");
        auto *sourceLabel = sourceRow->findChild<QLabel *>("lb_text1");
        auto *sourceDarker = sourceRow->findChild<QPushButton *>("iconDarker");
        auto *sourceBrighter = sourceRow->findChild<QPushButton *>("iconBrighter");
        if (!sourceLayout || !sourceSlider || !sourceLabel || !sourceDarker || !sourceBrighter) return;
        auto controls = std::make_unique<DeviceControls>();
        auto *entry = controls.get();
        entry->page = page;
        auto *row = new QWidget(page);
        copyAppearance(row, sourceRow);
        row->setObjectName("hellgatoKnobBrightnessRow");
        row->setFixedHeight(sourceRow->height());
        auto *layout = new QHBoxLayout(row);
        layout->setContentsMargins(sourceLayout->contentsMargins());
        layout->setSpacing(sourceLayout->spacing());
        entry->brightness = row;
        for (int index = 0; index < sourceLayout->count(); ++index) {
            auto *item = sourceLayout->itemAt(index);
            QWidget *widget = nullptr;
            if (auto *source = item->widget()) {
                if (source == sourceLabel) {
                    auto *label = new QLabel(row);
                    copyAppearance(label, source);
                    label->setAlignment(sourceLabel->alignment());
                    label->setMargin(sourceLabel->margin());
                    label->setIndent(sourceLabel->indent());
                    entry->label = label;
                    widget = label;
                } else if (source == sourceSlider) {
                    auto *slider = new QSlider(sourceSlider->orientation(), row);
                    copyAppearance(slider, source);
                    slider->setObjectName("hellgatoKnobBrightness");
                    slider->setRange(sourceSlider->minimum(), sourceSlider->maximum());
                    slider->setSingleStep(sourceSlider->singleStep());
                    slider->setPageStep(sourceSlider->pageStep());
                    slider->setInvertedAppearance(sourceSlider->invertedAppearance());
                    slider->setInvertedControls(sourceSlider->invertedControls());
                    slider->setTracking(true);
                    entry->slider = slider;
                    widget = slider;
                } else if (source == sourceDarker || source == sourceBrighter) {
                    auto *button = new QPushButton(row);
                    auto *prototype = qobject_cast<QPushButton *>(source);
                    copyAppearance(button, source);
                    button->setAutoDefault(prototype->autoDefault());
                    button->setAutoRepeat(prototype->autoRepeat());
                    button->setAutoRepeatDelay(prototype->autoRepeatDelay());
                    button->setAutoRepeatInterval(prototype->autoRepeatInterval());
                    const bool darker = source == sourceDarker;
                    button->setObjectName(darker ? "hellgatoKnobDarker" : "hellgatoKnobBrighter");
                    connect(button, &QPushButton::clicked, entry, [entry, darker] {
                        if (entry->slider) entry->slider->triggerAction(darker ? QAbstractSlider::SliderSingleStepSub
                                                                            : QAbstractSlider::SliderSingleStepAdd);
                    });
                    widget = button;
                } else { delete row; return; }
                layout->addWidget(widget, sourceLayout->stretch(index), item->alignment());
            } else if (auto *spacer = item->spacerItem()) {
                copySpacer(layout, spacer, sourceLayout->stretch(index));
            } else { delete row; return; }
        }
        if (!entry->slider || !entry->label) { delete row; return; }
        connect(entry->slider, &QSlider::sliderPressed, entry, [entry] { entry->editing = true; });
        connect(entry->slider, &QSlider::valueChanged, entry, [this, entry](int value) {
            if (!syncing_) queueControl(entry, value, !entry->slider->isSliderDown());
        });
        connect(entry->slider, &QSlider::sliderReleased, entry, [this, entry] {
            queueControl(entry, entry->slider->value(), true);
        });
        parentLayout->insertWidget(parentLayout->indexOf(sourceRow) + 1, row);
        auto *vibration = new QWidget(page);
        copyAppearance(vibration, sourceRow);
        vibration->setObjectName("hellgatoVibrationRow");
        vibration->setMinimumHeight(row->height());
        auto *vibrationLayout = new QHBoxLayout(vibration);
        auto *columnLayout = sourceLayout;
        auto *columnLabel = sourceLabel;
        int column = controlColumn(sourceLayout, sourceLabel, sourceDarker);
        if (auto *nameRow = page->findChild<QWidget *>("deviceNameRow", Qt::FindDirectChildrenOnly)) {
            auto *nameLayout = qobject_cast<QHBoxLayout *>(nameRow->layout());
            auto *nameLabel = nameRow->findChild<QLabel *>("lb_deviceNameText");
            auto *nameEdit = nameRow->findChild<QLineEdit *>("le_deviceNameValue");
            const int nameColumn = controlColumn(nameLayout, nameLabel, nameEdit);
            if (nameColumn >= 0) {
                columnLayout = nameLayout;
                columnLabel = nameLabel;
                column = nameColumn;
            }
        }
        vibrationLayout->setContentsMargins(columnLayout->contentsMargins());
        vibrationLayout->setDirection(columnLayout->direction());
        vibrationLayout->setSpacing(columnLayout->spacing());
        auto *vibrationLabel = new QLabel(vibration);
        copyAppearance(vibrationLabel, columnLabel);
        vibrationLabel->setAlignment(columnLabel->alignment());
        vibrationLabel->setMargin(columnLabel->margin());
        vibrationLabel->setIndent(columnLabel->indent());
        if (column < 0) vibrationLayout->addWidget(vibrationLabel);
        for (int index = 0; index < column; ++index) {
            auto *item = columnLayout->itemAt(index);
            if (auto *spacer = item->spacerItem())
                copySpacer(vibrationLayout, spacer, columnLayout->stretch(index));
            else
                vibrationLayout->addWidget(vibrationLabel, columnLayout->stretch(index), item->alignment());
        }
        auto *vibrationControls = new QWidget(vibration);
        auto *buttonLayout = new QHBoxLayout(vibrationControls);
        buttonLayout->setContentsMargins(0, 0, 0, 0);
        auto *vibrationOn = new VibrationButton(vibrationControls);
        auto *vibrationOff = new VibrationButton(vibrationControls);
        auto *vibrationState = new QLabel(vibrationControls);
        vibrationOn->setObjectName("hellgatoVibrationOn");
        vibrationOff->setObjectName("hellgatoVibrationOff");
        vibrationState->setObjectName("hellgatoVibrationState");
        vibrationState->setFont(sourceLabel->font());
        vibrationState->setPalette(columnLabel->palette());
        vibrationState->setForegroundRole(QPalette::WindowText);
        vibrationState->setStyleSheet(QStringLiteral("color: %1;").arg(
            columnLabel->palette().color(columnLabel->foregroundRole()).name()));
        vibrationState->hide();
        for (auto *button : {vibrationOn, vibrationOff}) {
            button->setFont(sourceLabel->font());
            button->setCheckable(true);
            button->setAutoDefault(false);
            connect(button, &QPushButton::pressed, entry, [this] { syncControls(); });
            // A release outside the button cancels the preview without sending a command.
            connect(button, &QPushButton::released, entry, [this] { syncControls(); }, Qt::QueuedConnection);
        }
        buttonLayout->addWidget(vibrationOn);
        buttonLayout->addWidget(vibrationOff);
        buttonLayout->addWidget(vibrationState);
        buttonLayout->addStretch();
        vibrationLayout->addWidget(vibrationControls, 1);
        connect(vibrationOn, &QPushButton::clicked, entry, [this, entry] { setVibration(entry, true); });
        connect(vibrationOff, &QPushButton::clicked, entry, [this, entry] { setVibration(entry, false); });
        entry->vibration = vibration;
        entry->vibrationLabel = vibrationLabel;
        entry->vibrationOn = vibrationOn;
        entry->vibrationOff = vibrationOff;
        entry->vibrationState = vibrationState;
        vibration->hide();
        parentLayout->insertWidget(parentLayout->indexOf(row) + 1, vibration);
        entry->firmwareButton = page->findChild<QWidget *>("clb_updateFW");
        const auto record = controls_.insert(controls_.end(), std::move(controls));
        connect(page, &QObject::destroyed, entry, [this, record] { controls_.erase(record); });
    }

    void restoreFirmware(DeviceControls *entry) {
        if (entry->firmwareButton && entry->firmwareCollapsed) {
            entry->firmwareButton->setMinimumSize(entry->firmwareMinimum);
            entry->firmwareButton->setMaximumSize(entry->firmwareMaximum);
            entry->firmwareCollapsed = false;
        }
    }

    void syncControls() {
        const auto text = editorText();
        syncing_ = true;
        for (const auto &controls : controls_) {
            auto *entry = controls.get();
            if (!entry->page) continue;
            const bool matching = selected(entry->page);
            entry->brightness->setVisible(matching && knobSupported());
            entry->brightness->setEnabled(matching && knobSupported() && ready());
            entry->label->setText(text["editor_knob_brightness"].toString());
            if (!entry->brightness->toolTip().isEmpty())
                entry->brightness->setToolTip(text["editor_knob_brightness_error"].toString());
            if (state_["serial"] == config_["serial"] && !entry->editing && entry->pendingValue < 0 && !entry->slider->isSliderDown()) {
                QSignalBlocker block(entry->slider);
                entry->slider->setValue(state_["knobBrightness"].toInt(100));
            }
            if (entry->vibration && entry->vibrationLabel && entry->vibrationOn && entry->vibrationOff && entry->vibrationState) {
                const bool capable = matching && vibrationReady();
                auto enabled = vibrationSelection_ ? QJsonValue(*vibrationSelection_) : state_.value("vibrationEnabled");
                if (entry->vibrationOn->isDown()) enabled = true;
                if (entry->vibrationOff->isDown()) enabled = false;
                entry->vibration->setVisible(capable);
                entry->vibration->setEnabled(capable);
                entry->vibrationOn->setChecked(capable && enabled.isBool() && enabled.toBool());
                entry->vibrationOff->setChecked(capable && enabled.isBool() && !enabled.toBool());
                entry->vibrationState->setVisible(capable && !enabled.isBool());
                if (!capable) entry->vibrationError = false;
                entry->vibrationLabel->setText(text["editor_vibration"].toString());
                entry->vibrationOn->setText(text["editor_vibration_on"].toString());
                entry->vibrationOff->setText(text["editor_vibration_off"].toString());
                entry->vibrationState->setText(text["editor_vibration_state_unavailable"].toString());
                entry->vibration->setToolTip(text[entry->vibrationError ? "editor_vibration_save_error" : "editor_vibration_saved_on_device"].toString());
            }
            if (entry->firmwareButton && matching) {
                if (!entry->firmwareCollapsed) {
                    entry->firmwareMinimum = entry->firmwareButton->minimumSize();
                    entry->firmwareMaximum = entry->firmwareButton->maximumSize();
                    entry->firmwareCollapsed = true;
                }
                // Preserve the host's own visibility and enabled state for real devices.
                entry->firmwareButton->setFixedSize(0, 0);
            } else restoreFirmware(entry);
        }
        syncing_ = false;
    }

    void refresh() {
        const auto runtimePath = config_["runtimeConfig"].toString();
        if (!runtimePath.isEmpty()) {
            QFile runtime(runtimePath);
            QJsonObject next;
            if (runtime.open(QIODevice::ReadOnly) && runtime.size() <= 65536)
                next = QJsonDocument::fromJson(runtime.readAll()).object();
            const QUrl endpoint(next["endpoint"].toString());
            const auto token = next["token"].toString();
            bool validEndpoint = endpoint == QUrl(QStringLiteral("http://127.0.0.1:5345"));
#ifdef HELLGATO_NATIVE_UI_TEST
            validEndpoint = endpoint.scheme() == "http" && endpoint.host() == "127.0.0.1" && endpoint.port() > 0;
#endif
            if (!validEndpoint || token.size() < 32 ||
                token.contains(QRegularExpression("\\s"))) {
                state_ = QJsonObject();
                revokeFastInput();
                syncControls();
                return;
            }
            QString serial = config_["serial"].toString();
            if (serial == "HGMOCK000000" && QRegularExpression("^HGMOCK[0-9]{6}$").match(next["serial"].toString()).hasMatch())
                serial = next["serial"].toString();
            for (auto *window : QApplication::topLevelWidgets()) {
                for (auto *row : window->findChildren<QWidget *>("brightnessRow")) {
                    const auto selected = selectedSerial(row->parentWidget());
                    if (row->isVisible() && QRegularExpression("^HGMOCK[0-9]{6}$").match(selected).hasMatch())
                        serial = selected;
                }
            }
            if (config_["token"].toString() != token || config_["serial"].toString() != serial) {
                config_["token"] = token;
                config_["endpoint"] = next["endpoint"];
                config_["serial"] = serial;
                resetDeviceState();
                readState();
            }
        }
        if (clock_.elapsed() >= fastInputLeaseUntil_) revokeFastInput();
        const bool eligible = !config_["diagnosticsOnly"].toBool() && config_["autoReconnect"].toBool() &&
            state_["serial"].toString() == config_["serial"].toString() && state_["connected"].toBool() &&
            state_["connectionDesired"].toBool() && state_["networkListening"].toBool() && state_["hostConnected"].isBool();
        reconnect_.poll(eligible, state_["hostConnected"].toBool(), clock_.elapsed());
        if (!config_["diagnosticsOnly"].toBool()) {
            for (auto *window : QApplication::topLevelWidgets()) {
                for (auto *row : window->findChildren<QWidget *>("brightnessRow")) {
                    auto *page = row->parentWidget();
                    auto *layout = qobject_cast<QVBoxLayout *>(page ? page->layout() : nullptr);
                    if (!layout || layout->indexOf(row) < 0 || !page->findChild<QObject *>("lb_SNValue")) continue;
                    bool known = false;
                    for (const auto &entry : controls_) if (entry->page == page) { known = true; break; }
                    if (!known && selected(page)) install(page, row, layout);
                }
            }
            syncControls();
            if (++ticks_ >= 6) { ticks_ = 0; readState(); }
        }
        const auto diagnostics = config_["diagnosticsPath"].toString();
        if (!diagnostics.isEmpty() && ++diagnosticTicks_ >= 13) {
            diagnosticTicks_ = 0;
            if (config_["diagnosticsOnly"].toBool()) writeDiagnostics(diagnostics);
            else {
                int count = 0;
                for (const auto &entry : controls_) if (entry->page && selected(entry->page)) ++count;
                QSaveFile output(diagnostics);
                if (output.open(QIODevice::WriteOnly)) {
                    output.write(QJsonDocument(QJsonObject{{"event", "nativeUiReady"}, {"qtVersion", qVersion()},
                        {"serial", config_["serial"]}, {"controls", count}, {"connected", ready()},
                        {"reconnect", reconnect_.status()}}).toJson());
                    output.commit();
                }
            }
        }
    }
    QJsonObject config_;
    QJsonObject state_;
    QNetworkAccessManager network_;
    LocalDockReconnect reconnect_;
    FastInputInterval fastInput_;
    QElapsedTimer clock_;
    quint64 configEpoch_ = 0;
    quint64 vibrationRevision_ = 0;
    quint64 fastInputReportRevision_ = 0;
    qint64 fastInputLeaseUntil_ = 0;
    qint64 nextFastInputReportAt_ = 0;
    int fastInputIntervalUs_ = -1;
    QString fastInputStatus_;
    std::list<std::unique_ptr<DeviceControls>> controls_;
    bool statePending_ = false;
    bool brightnessPending_ = false;
    bool fastInputStatusPending_ = false;
    std::optional<bool> vibrationSelection_;
    bool syncing_ = false;
    int ticks_ = 0;
    int diagnosticTicks_ = 0;
};
}

extern "C" __declspec(dllexport) DWORD WINAPI HellgatoInitialize(void *argument) {
    if (!qApp || !qobject_cast<QApplication *>(qApp)) return 1;
    QFile config(QString::fromWCharArray(static_cast<const wchar_t *>(argument)));
    if (!config.open(QIODevice::ReadOnly)) return 2;
    const auto document = QJsonDocument::fromJson(config.readAll());
    if (!document.isObject()) return 3;
    const auto settings = document.object();
    const QUrl endpoint(settings["endpoint"].toString());
    if (endpoint.scheme() != "http" || endpoint.host() != "127.0.0.1" || endpoint.port() != 5345 ||
        !endpoint.path().isEmpty() || endpoint.hasQuery() || endpoint.hasFragment() || !endpoint.userInfo().isEmpty() ||
        settings["token"].toString().size() < 32 || settings["token"].toString().contains(QRegularExpression("\\s")) ||
        !QRegularExpression("^HGMOCK[0-9]{6}$").match(settings["serial"].toString()).hasMatch() ||
        settings.contains("autoReconnect") && !settings["autoReconnect"].isBool()) return 5;
    return QMetaObject::invokeMethod(qApp, [settings] {
        auto *existing = qApp->findChild<QObject *>("hellgatoNativeBrightnessRowV2", Qt::FindDirectChildrenOnly);
        if (existing) static_cast<NativeUi *>(existing)->configure(settings);
        else new NativeUi(settings);
    }, Qt::QueuedConnection) ? 0 : 4;
}

extern "C" __declspec(dllexport) DWORD WINAPI HellgatoShutdown(void *) {
    if (!qApp) return 1;
    return QMetaObject::invokeMethod(qApp, [] {
        if (auto *context = qApp->findChild<QObject *>("hellgatoNativeBrightnessRowV2", Qt::FindDirectChildrenOnly))
            context->deleteLater();
    }, Qt::QueuedConnection) ? 0 : 4;
}

extern "C" __declspec(dllexport) DWORD WINAPI HellgatoInitializePrepared(void *argument) {
    if (!qApp || !qobject_cast<QApplication *>(qApp)) return 1;
    const QString path = QString::fromWCharArray(static_cast<const wchar_t *>(argument));
    QFile file(path);
    if (!file.open(QIODevice::ReadOnly) || file.size() > 65536) return 2;
    auto settings = QJsonDocument::fromJson(file.readAll()).object();
    if (settings["schemaVersion"].toInt() != 1 || !QDir::isAbsolutePath(settings["runtimeConfig"].toString())) return 3;
    QFile lineup(QFileInfo(path).dir().filePath("HellgatoLineup.bin"));
    if (!lineup.open(QIODevice::ReadOnly) || lineup.size() > 12 + 65534 * 128 + 164) return 3;
    const auto bytes = lineup.readAll();
    if (bytes.size() < 124 || bytes.left(8) != QByteArray("HGLINE1\0", 8)) return 3;
    quint32 count = 0;
    std::memcpy(&count, bytes.constData() + 8, sizeof(count));
    if (count > 65534) return 3;
    const auto trailer = 12 + count * 128;
    const bool legacy = bytes.size() == trailer + 112 && bytes.mid(trailer, 8) == QByteArray("HGLAYT2\0", 8);
    const bool current = bytes.size() == trailer + 164 && bytes.mid(trailer, 8) == QByteArray("HGLAYT3\0", 8);
    if (!legacy && !current) return 3;
    QJsonObject models;
    for (quint32 index = 0; index < count; ++index) {
        const auto record = bytes.mid(12 + index * 128, 128);
        models[QString::fromLatin1(record.left(9))] = record.at(87) == 1;
    }
    settings["preparedModels"] = models;
    settings["serial"] = "HGMOCK000000";
    return QMetaObject::invokeMethod(qApp, [settings] {
        auto *existing = qApp->findChild<QObject *>("hellgatoNativeBrightnessRowV2", Qt::FindDirectChildrenOnly);
        if (existing) static_cast<NativeUi *>(existing)->configure(settings);
        else new NativeUi(settings);
    }, Qt::QueuedConnection) ? 0 : 4;
}

BOOL WINAPI DllMain(HINSTANCE, DWORD, LPVOID) { return TRUE; }
