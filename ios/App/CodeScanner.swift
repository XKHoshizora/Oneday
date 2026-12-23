import AVFoundation
import CoreImage
import PhotosUI
import UIKit
import VisionKit

/// Reads one QR code, from the camera or from a picked photo, and reports its text, or nil when cancelled.
@MainActor
final class CodeScanner: UIViewController, DataScannerViewControllerDelegate, PHPickerViewControllerDelegate, UIAdaptivePresentationControllerDelegate {
    private let completion: (String?) -> Void
    private var finished = false
    private var camera: DataScannerViewController?
    private let message = UILabel()

    init(completion: @escaping (String?) -> Void) {
        self.completion = completion
        super.init(nibName: nil, bundle: nil)
        modalPresentationStyle = .fullScreen
    }

    required init?(coder: NSCoder) { nil }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .black
        message.text = "扫描节点或订阅二维码"
        message.textColor = .white
        message.font = .preferredFont(forTextStyle: .subheadline)
        message.numberOfLines = 0
        message.textAlignment = .center

        var close = UIButton.Configuration.plain()
        close.image = UIImage(systemName: "xmark")
        close.baseForegroundColor = .white
        var photos = UIButton.Configuration.filled()
        photos.title = "从相册选择"
        photos.image = UIImage(systemName: "photo")
        photos.imagePadding = 8
        photos.cornerStyle = .capsule
        photos.baseBackgroundColor = UIColor(white: 1, alpha: 0.18)
        photos.baseForegroundColor = .white
        photos.contentInsets = NSDirectionalEdgeInsets(top: 12, leading: 20, bottom: 12, trailing: 20)
        let closeButton = UIButton(configuration: close, primaryAction: UIAction { [weak self] _ in self?.finish(nil) })
        closeButton.accessibilityLabel = "取消"
        let photosButton = UIButton(configuration: photos, primaryAction: UIAction { [weak self] _ in self?.pickPhoto() })

        for item in [message, closeButton, photosButton] as [UIView] {
            item.translatesAutoresizingMaskIntoConstraints = false
            view.addSubview(item)
        }
        let guide = view.safeAreaLayoutGuide
        NSLayoutConstraint.activate([
            closeButton.topAnchor.constraint(equalTo: guide.topAnchor, constant: 8),
            closeButton.trailingAnchor.constraint(equalTo: guide.trailingAnchor, constant: -12),
            closeButton.widthAnchor.constraint(equalToConstant: 44),
            closeButton.heightAnchor.constraint(equalToConstant: 44),
            message.centerYAnchor.constraint(equalTo: closeButton.centerYAnchor),
            message.leadingAnchor.constraint(equalTo: guide.leadingAnchor, constant: 64),
            message.trailingAnchor.constraint(equalTo: guide.trailingAnchor, constant: -64),
            photosButton.centerXAnchor.constraint(equalTo: guide.centerXAnchor),
            photosButton.bottomAnchor.constraint(equalTo: guide.bottomAnchor, constant: -24),
        ])
        Task { await startCamera() }
    }

    // Without a camera, as on the simulator or when access is denied, photos still work.
    private func startCamera() async {
        guard DataScannerViewController.isSupported, await AVCaptureDevice.requestAccess(for: .video),
              DataScannerViewController.isAvailable else {
            message.text = "无法使用相机。可在「设置」中允许有朝使用相机，或从相册选择二维码图片。"
            return
        }
        let scanner = DataScannerViewController(recognizedDataTypes: [.barcode(symbologies: [.qr])], isGuidanceEnabled: true, isHighlightingEnabled: true)
        scanner.delegate = self
        addChild(scanner)
        scanner.view.frame = view.bounds
        scanner.view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        view.insertSubview(scanner.view, at: 0)
        scanner.didMove(toParent: self)
        camera = scanner
        try? scanner.startScanning()
    }

    func dataScanner(_ dataScanner: DataScannerViewController, didAdd addedItems: [RecognizedItem], allItems: [RecognizedItem]) {
        for case let .barcode(code) in addedItems {
            if let text = code.payloadStringValue {
                finish(text)
                return
            }
        }
    }

    private func pickPhoto() {
        var configuration = PHPickerConfiguration()
        configuration.filter = .images
        let picker = PHPickerViewController(configuration: configuration)
        picker.delegate = self
        picker.presentationController?.delegate = self
        camera?.stopScanning()
        present(picker, animated: true)
    }

    // Swiping the picker away reports no result.
    func presentationControllerDidDismiss(_ presentationController: UIPresentationController) {
        try? camera?.startScanning()
    }

    func picker(_ picker: PHPickerViewController, didFinishPicking results: [PHPickerResult]) {
        picker.dismiss(animated: true) { [weak self] in
            try? self?.camera?.startScanning()
            self?.readPhoto(results.first?.itemProvider)
        }
    }

    private func readPhoto(_ provider: NSItemProvider?) {
        guard let provider, provider.canLoadObject(ofClass: UIImage.self) else { return }
        provider.loadObject(ofClass: UIImage.self) { [weak self] image, _ in
            let text = (image as? UIImage)?.cgImage.flatMap(Self.qrText)
            Task { @MainActor in
                guard let self else { return }
                if let text { self.finish(text) } else { self.message.text = "没有在这张图片中找到二维码。" }
            }
        }
    }

    // Vision's barcode reader needs an inference context the simulator lacks; Core Image reads screenshots everywhere.
    private nonisolated static func qrText(in image: CGImage) -> String? {
        let detector = CIDetector(ofType: CIDetectorTypeQRCode, context: nil, options: [CIDetectorAccuracy: CIDetectorAccuracyHigh])
        return detector?.features(in: CIImage(cgImage: image)).lazy.compactMap { ($0 as? CIQRCodeFeature)?.messageString }.first
    }

    private func finish(_ text: String?) {
        // Through the presenter, because dismissing self closes only a picker that is still up. Before the
        // guard, so the close button still works if UIKit drops an earlier dismissal.
        presentingViewController?.dismiss(animated: true)
        guard !finished else { return }
        finished = true
        if text != nil { UINotificationFeedbackGenerator().notificationOccurred(.success) }
        completion(text)
    }
}
