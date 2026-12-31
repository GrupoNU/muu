Pod::Spec.new do |s|
  s.name           = 'MuuDevice'
  s.version        = '0.1.0'
  s.summary        = "What Muu's app needs from the phone: a key in the Secure Enclave and SRV records"
  s.description    = s.summary
  s.license        = 'AGPL-3.0-or-later'
  s.author         = 'Muu contributors'
  s.homepage       = 'https://github.com/GrupoNU/muu'
  s.platforms      = { :ios => '16.7' }
  s.source         = { git: 'https://github.com/GrupoNU/muu.git' }
  s.static_framework = true

  s.dependency 'Expo'
  s.dependency 'ExpoModulesCore'

  s.source_files = '**/*.swift'
  s.pod_target_xcconfig = { 'DEFINES_MODULE' => 'YES' }
end
